// The private protocol between the server and a script's helper process: length-prefixed
// frames over the helper's stdin and stdout. A frame is two big-endian lengths, a small JSON
// header, and a payload, usually JSON text the script or a tool produced. Lengths are checked
// before anything is collected, since the server treats the helper as untrusted.
import type { JavaScriptLimits } from "./limits.ts"

const MAX_HEADER = 16_384

/**
 * QuickJS checks this itself and throws an error the script can catch. V8's stack, which its
 * WebAssembly also uses, must be larger (`V8_STACK_KB`), or deep recursion ends the script
 * instead. Windows gives a process 1 MiB of stack, so there both stay small.
 */
export const GUEST_STACK_BYTES = process.platform === "win32" ? 192 * 1024 : 512 * 1024
export const V8_STACK_KB = process.platform === "win32" ? 984 : 3900

/** What the interpreter's own data and stack take of its WebAssembly memory, before any guest's. */
export const INTERPRETER_BYTES = 5 * 2 ** 20

/**
 * The last line of console output when there was more than the helper sends, in place of a whole
 * line: the start of one could hold the start of a secret, which then no longer reads as one.
 */
export const LOGS_DROPPED = "[more output was dropped]"

export interface Frame {
  readonly header: unknown
  readonly payload: string
}

/** The payload of the first frame to the helper. */
export interface Start {
  readonly code: string
  readonly bootstrap: string
  readonly names: ReadonlyArray<string>
  /** `JavaScriptOptions.anyTool`. */
  readonly anyTool?: number | undefined
  readonly limits: JavaScriptLimits
  /** What `scratch` may hold. Absent: the script has none. */
  readonly scratchBytes?: number
  /** The names under `fn`. Absent: there is none. */
  readonly functions?: ReadonlyArray<string> | undefined
  /** Only parses this function, instead of running anything. The result is its problem, or null. */
  readonly check?: FunctionSource | undefined
  /**
   * Has each function's `begin` and `end` carry what it was given and gave (`TracedText`) or why it
   * failed (`TracedFailure`), as JSON: at most this many characters of each. Absent: they don't.
   */
  readonly trace?: number | undefined
}

/** The start of a longer JSON text. `bytes`: the whole text's size in UTF-8. */
export interface TracedText {
  readonly text: string
  readonly bytes: number
}

/** Why the use of a function failed, apart from the message its caller gets. */
export interface TracedFailure {
  /**
   * `syntax`, `schema`: the definition can't be used, and nothing ran. `arguments`: nor with these.
   * `result`: it returned something else than declared, or no JSON; `size`, too much of it. `memory`:
   * there was none left. `thrown`: anything its code threw. `unfinished`: it left calls running.
   * `refused`: it wasn't begun.
   */
  readonly why: "syntax" | "schema" | "arguments" | "result" | "size" | "memory" | "thrown" | "unfinished" | "refused"
  /** Without the function's name and place. An error of a function it called is that one's message. */
  readonly cause: string
  /** Whether what it threw came from a function it called. */
  readonly passed: boolean
  /** In its body, from 1. */
  readonly line?: number | undefined
  readonly column?: number | undefined
}

/** The first `length` characters, or one less than cut one in two. */
export const startOf = (text: string, length: number): TracedText => {
  const cut = text.length > length && /[\uD800-\uDBFF]/.test(text[length - 1] ?? "") ? length - 1 : length
  return { text: text.slice(0, cut), bytes: Buffer.byteLength(text) }
}

/** A saved function as the helper compiles it: the payload of `source`. */
export interface FunctionSource {
  readonly body: string
  readonly parameters: unknown
  readonly result: unknown
}

export type ToHelper =
  | { readonly type: "start" }
  | { readonly type: "result"; readonly id: number; readonly ok: boolean }
  /** One kept value, before `start`. */
  | { readonly type: "scratch"; readonly key: string }
  /** Once for each function, before the first use of it is granted. */
  | { readonly type: "source"; readonly name: string }

/**
 * `ready`: first and once, before any guest code runs. `idle`: nothing left to run until another
 * result, having received `results` of them. `call`, `begin` and `end` each get a result, and share
 * one count of ids. A function's use is named by its `begin`'s id: `frame` in its calls and its end,
 * `caller` in the uses its code begins. Absent, or 0: the script's own code. `closed`: that code is
 * over while calls it caused are unsettled, so those not started yet mustn't start. Its `end` comes
 * once they're all answered.
 */
export type FromHelper =
  | { readonly type: "ready" }
  | { readonly type: "call"; readonly id: number; readonly name: string; readonly frame?: number }
  | { readonly type: "begin"; readonly id: number; readonly name: string; readonly caller: number }
  | { readonly type: "end"; readonly id: number; readonly frame: number; readonly ok: boolean }
  | { readonly type: "closed"; readonly frame: number }
  | { readonly type: "log" }
  | { readonly type: "image" }
  | { readonly type: "idle"; readonly results: number }
  | { readonly type: "done"; readonly outcome: "value" | "empty" | "error" }
  /** What the script did with `scratch` so far, or in all. */
  | { readonly type: "scratchActivity"; readonly final: boolean }
  /** One change of a script that succeeded, just before `done`. */
  | { readonly type: "scratchWrite"; readonly key: string; readonly deleted: boolean }

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

/** The header as a message, or undefined when it isn't one. */
export const fromHelper = (header: unknown): FromHelper | undefined => {
  if (typeof header !== "object" || header === null) return undefined
  const {
    type,
    id,
    name,
    results,
    outcome,
    final,
    key,
    deleted,
    frame = 0,
    caller,
    ok
  } = header as Record<string, unknown>
  switch (type) {
    case "call":
      return count(id) && typeof name === "string" && count(frame) ? { type, id, name, frame } : undefined
    case "begin":
      return count(id) && typeof name === "string" && count(caller) ? { type, id, name, caller } : undefined
    case "end":
      return count(id) && count(frame) && typeof ok === "boolean" ? { type, id, frame, ok } : undefined
    case "closed":
      return count(frame) ? { type, frame } : undefined
    case "ready":
    case "log":
    case "image":
      return { type }
    case "idle":
      return count(results) ? { type, results } : undefined
    case "done":
      return outcome === "value" || outcome === "empty" || outcome === "error" ? { type, outcome } : undefined
    case "scratchActivity":
      return typeof final === "boolean" ? { type, final } : undefined
    case "scratchWrite":
      return typeof key === "string" && typeof deleted === "boolean" ? { type, key, deleted } : undefined
    default:
      return undefined
  }
}

export const encodeFrame = (header: ToHelper | FromHelper, payload: string | Buffer = ""): Buffer => {
  const head = Buffer.from(JSON.stringify(header))
  const size = Buffer.byteLength(payload)
  const frame = Buffer.allocUnsafe(8 + head.length + size)
  frame.writeUInt32BE(head.length, 0)
  frame.writeUInt32BE(size, 4)
  head.copy(frame, 8)
  if (typeof payload === "string") frame.write(payload, 8 + head.length)
  else payload.copy(frame, 8 + head.length)
  return frame
}

export class FrameReader {
  #chunks: Array<Buffer> = []
  #size = 0
  /** Bytes to wait for before looking again, so a large frame's chunks are joined once. */
  #need = 8
  readonly #maxPayload: number

  constructor(maxPayload: number) {
    this.#maxPayload = maxPayload
  }

  /** The frames this chunk completes. Throws on one that is oversized or has no JSON header. */
  *push(chunk: Buffer): Generator<Frame> {
    this.#chunks.push(chunk)
    this.#size += chunk.length
    while (this.#size >= this.#need) {
      const all = this.#chunks.length === 1 ? this.#chunks[0]! : Buffer.concat(this.#chunks)
      this.#chunks = [all]
      const head = 8 + all.readUInt32BE(0)
      const payload = all.readUInt32BE(4)
      if (head - 8 > MAX_HEADER || payload > this.#maxPayload) throw new RangeError("Oversized frame")
      if (all.length < head + payload) {
        this.#need = head + payload
        return
      }
      const rest = all.subarray(head + payload)
      this.#chunks = [rest]
      this.#size = rest.length
      this.#need = 8
      yield { header: JSON.parse(all.toString("utf8", 8, head)), payload: all.toString("utf8", head, head + payload) }
    }
  }
}
