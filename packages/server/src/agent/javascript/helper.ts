// One script's process: QuickJS compiled to WebAssembly, holding one fresh context, and the
// pipe to the server. runtime.ts starts it with no permissions and ends it when the script is
// done, so nothing here is reused or cleaned up. It holds nothing worth protecting: names,
// limits and what the tools returned.
import { writeSync } from "node:fs"
import variant from "@jitl/quickjs-wasmfile-release-sync"
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSHandle } from "quickjs-emscripten-core"
import { DATA_SHAPE, makeEncoder } from "./data.ts"
import { guestPrelude, type GuestConfig, type GuestHost } from "./guest.ts"
import { SCRATCH_KEY_LENGTH, ScratchDraft } from "./scratchData.ts"
import {
  encodeFrame,
  FrameReader,
  type FromHelper,
  GUEST_STACK_BYTES,
  type Start,
  type ToHelper,
  WASM_HEADROOM_BYTES
} from "./protocol.ts"

/** Node's own global, which its types leave to the browser's. */
declare const WebAssembly: {
  readonly Memory: new (pages: { initial: number; maximum: number }) => { readonly buffer: ArrayBuffer }
}

const PAGE = 65_536
/** So a loop of empty lines ends too. */
const MAX_LOGS = 1000
const SCRIPT = "script.js"
/** The body starts on the line after this, so its columns are its own and its lines one off. */
const BEFORE = "async function () {\n"

/** Synchronous, so what a script did reaches the server even if it never yields again. */
const send = (header: FromHelper, payload?: string) => {
  const frame = encodeFrame(header, payload)
  for (let sent = 0; sent < frame.length;) {
    try {
      sent += writeSync(1, frame, sent)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") process.exit(1)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
    }
  }
}

const start = async ({ code, bootstrap, names, limits, scratchBytes }: Start, kept: Map<string, string>) => {
  const memory = new WebAssembly.Memory({
    initial: 256,
    maximum: Math.ceil((limits.memoryBytes + WASM_HEADROOM_BYTES) / PAGE)
  })
  const quickjs = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory: memory }))
  const runtime = quickjs.newRuntime()
  runtime.setMemoryLimit(limits.memoryBytes)
  runtime.setMaxStackSize(GUEST_STACK_BYTES)
  const context = runtime.newContext()

  const scratch = new ScratchDraft(kept, scratchBytes ?? 0)
  let sentActivity = ""
  /** Before anything that may end the script from outside, and once at its own end. */
  const sendActivity = (final: boolean) => {
    if (scratchBytes === undefined || !(final || scratch.news)) return
    const activity = JSON.stringify(scratch.activity())
    if (!final && activity === sentActivity) return
    sentActivity = activity
    send({ type: "scratchActivity", final }, activity)
  }

  let done = false
  let issued = 0
  let settled = 0
  let activeMs = 0
  let enteredAt = 0
  let expired = false
  const parent = process.ppid
  runtime.setInterruptHandler(() => {
    // The server is gone: nothing else ends a script that never yields.
    if (process.ppid !== parent) process.exit(1)
    expired ||= activeMs + performance.now() - enteredAt > limits.activeMs
    return expired
  })

  const finish = (outcome: "value" | "empty" | "error", text?: string) => {
    if (done) return
    done = true
    sendActivity(true)
    if (outcome !== "error")
      for (const [key, value] of scratch.changes())
        send({ type: "scratchWrite", key, deleted: value === undefined }, value)
    send({ type: "done", outcome }, text)
  }
  const scriptLines = code.split("\n").length
  const finishError = (name: string, message: string, stack: string) => {
    if (expired) return finish("error", `The script ran longer than its limit of ${limits.activeMs / 1000} s`)
    const memoryLimit = `(limit ${Math.floor(limits.memoryBytes / 2 ** 20)} MiB)`
    if (message.startsWith("out of memory")) return finish("error", `The script ran out of memory ${memoryLimit}`)
    // What QuickJS throws when there's no room for an error either, though a script can too.
    if (message === "The script threw null")
      return finish("error", `The script threw null, usually because it ran out of memory ${memoryLimit}`)
    const at = /script\.js:(\d{1,9})(?::(\d{1,9}))?/.exec(stack)
    const line = at ? Math.min(scriptLines, Math.max(1, Number(at[1]) - 1)) : 0
    const place = at ? ` (line ${line}${at[2] ? `, column ${at[2]}` : ""})` : ""
    finish("error", `${name}: ${message}${place}`)
  }

  /** Runs guest code on the script's clock. False once the script is over. */
  const enter = (run: () => { error?: QuickJSHandle | undefined }): boolean => {
    enteredAt = performance.now()
    try {
      const { error } = run()
      if (error) {
        const thrown = context.dump(error) as { name?: unknown; message?: unknown; stack?: unknown } | null
        finishError(String(thrown?.name ?? "Error"), String(thrown?.message ?? thrown), String(thrown?.stack ?? ""))
      }
    } catch (error) {
      // V8's own stack ran out inside the interpreter, or the interpreter trapped. Its state is
      // no longer sound, so the script can't go on.
      finish(
        "error",
        error instanceof RangeError
          ? "RangeError: The script is nested or recurses too deeply"
          : "The JavaScript runtime stopped unexpectedly"
      )
    }
    activeMs += performance.now() - enteredAt
    if (expired) finishError("", "", "")
    return !done
  }

  const text = (handle: QuickJSHandle) => context.getString(handle)
  let logged = 0
  let logs = 0
  /** JSON is never empty: that's what QuickJS gives when it has no memory left for the copy. */
  const jsonOf = (handle: QuickJSHandle | undefined) => {
    const json = text(handle!)
    if (json === "") throw Object.assign(new Error("out of memory"), { name: "InternalError" })
    return json
  }
  const keyOf = (handle: QuickJSHandle | undefined) => JSON.parse(jsonOf(handle)) as string
  const textOrNone = (value: string | undefined) => (value === undefined ? context.undefined : context.newString(value))
  const host: { [Name in keyof GuestHost]: (...args: Array<QuickJSHandle>) => QuickJSHandle | void } = {
    call: (id, name, args) => {
      const payload = text(args!)
      if (Buffer.byteLength(payload) > limits.argumentBytes)
        throw new TypeError(`arguments is larger than ${limits.argumentBytes} bytes of JSON`)
      issued++
      sendActivity(false)
      send({ type: "call", id: context.getNumber(id!), name: text(name!) }, payload)
    },
    log: (line) => {
      if (logs >= MAX_LOGS || logged >= limits.logBytes) return
      let payload = Buffer.from(text(line!))
      if (++logs === MAX_LOGS || logged + payload.length > limits.logBytes) {
        payload = Buffer.from(`${payload.toString("utf8", 0, limits.logBytes - logged)} [more output was dropped]`)
        logs = MAX_LOGS
      }
      logged += payload.length
      send({ type: "log" }, payload.toString())
    },
    image: (handle) => send({ type: "image" }, text(handle!)),
    scratchGet: (key) => textOrNone(scratch.get(keyOf(key))),
    scratchSet: (key, value) => textOrNone(scratch.set(keyOf(key), jsonOf(value))),
    scratchDelete: (key) => (scratch.delete(keyOf(key)) ? context.true : context.false),
    scratchKeys: () => context.newString(JSON.stringify(scratch.keys())),
    value: (value) => {
      if (context.typeof(value!) === "undefined") return finish("empty")
      const payload = text(value!)
      if (Buffer.byteLength(payload) > limits.returnBytes)
        return finish("error", `TypeError: The returned value is larger than ${limits.returnBytes} bytes of JSON`)
      finish("value", payload)
    },
    error: (name, message, stack) => finishError(text(name!), text(message!), text(stack!))
  }

  const hostObject = context.newObject()
  for (const [name, implementation] of Object.entries(host))
    context.setProp(
      hostObject,
      name,
      context.newFunction(name, (...args) => implementation(...args))
    )
  const config: GuestConfig = {
    names,
    images: limits.images,
    argumentLimits: { length: limits.argumentBytes, ...DATA_SHAPE },
    returnLimits: { length: limits.returnBytes, ...DATA_SHAPE },
    logLimits: { length: limits.logBytes, ...DATA_SHAPE },
    ...(scratchBytes !== undefined && {
      scratch: { value: { length: scratchBytes, ...DATA_SHAPE }, keyLength: SCRATCH_KEY_LENGTH }
    })
  }

  /** The value of fixed or already checked source, or undefined when it failed. */
  const evaluate = (source: string, file: string) => {
    let value: QuickJSHandle | undefined
    enter(() => {
      const result = context.evalCode(source, file, { type: "global", strict: true })
      if (!result.error) value = result.value
      return result
    })
    return value
  }
  const call = (target: QuickJSHandle, ...args: Array<QuickJSHandle>) =>
    enter(() => context.callFunction(target, context.undefined, ...args))

  /** Runs what can run, then says it's waiting, or ends a script nothing can wake. */
  const drain = () => {
    while (!done && runtime.hasPendingJob()) enter(() => runtime.executePendingJobs(1))
    if (done) return
    if (issued === settled) return finish("error", "The script is waiting for a promise that nothing will settle")
    sendActivity(false)
    send({ type: "idle", results: settled, memoryBytes: memory.buffer.byteLength })
  }

  const prelude = evaluate(`(${guestPrelude.toString()})`, "prelude.js")!
  const encoder = evaluate(`(${makeEncoder.toString()})`, "prelude.js")!
  const guest = context.unwrapResult(
    context.callFunction(prelude, context.undefined, hostObject, context.newString(JSON.stringify(config)), encoder)
  )
  const [lock, run, settle] = ["lock", "run", "settle"].map((name) => context.getProp(guest, name)) as [
    QuickJSHandle,
    QuickJSHandle,
    QuickJSHandle
  ]
  if (bootstrap !== "") evaluate(bootstrap, "bootstrap.js")
  if (!done) call(lock)
  if (!done) {
    const source = `${BEFORE}${code}\n}`
    const body = evaluate(`(${source})`, SCRIPT)
    if (body && !done) call(run, body, context.newString(source))
    drain()
  }

  return (id: number, ok: boolean, payload: string) => {
    if (done) return
    settled++
    let value: QuickJSHandle | undefined
    enter(() => {
      value = context.newString(payload)
      return context.callFunction(
        settle,
        context.undefined,
        context.newNumber(id),
        ok ? context.true : context.false,
        value
      )
    })
    value?.dispose()
    drain()
  }
}

const reader = new FrameReader(Number.MAX_SAFE_INTEGER)
const kept = new Map<string, string>()
let settle: Promise<Awaited<ReturnType<typeof start>>> | undefined
process.stdin.on("data", (chunk: Buffer) => {
  for (const { header, payload } of reader.push(chunk)) {
    const message = header as ToHelper
    if (message.type === "start") settle = start(JSON.parse(payload) as Start, kept)
    else if (message.type === "scratch") kept.set(message.key, payload)
    else void settle!.then((run) => run(message.id, message.ok, payload))
  }
})
process.stdin.on("end", () => process.exit(0))
