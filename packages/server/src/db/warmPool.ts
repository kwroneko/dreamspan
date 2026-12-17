// Test-only pool of warm DB writer/reader Worker threads (enabled via RP_TEST_WARM_DB_WORKERS=1).
// Each borrowed Worker serves one isolated SQLite database over a fresh MessageChannel and returns
// to the idle pool only after its SQLite scope has completely closed.
import { EventEmitter } from "node:events"
import { MessageChannel, type ResourceLimits, Worker, type Transferable } from "node:worker_threads"

interface IdleEntry {
  readonly worker: Worker
  readonly timer: ReturnType<typeof setTimeout>
}

// Keep at most 1 idle worker per entry script per Vitest process, reap it after
// 5 s of inactivity, and recycle it after MAX_USES borrows so warm V8 isolates
// never accumulate unbounded heap or native fragmentation across long runs.
const MAX_IDLE_PER_KEY = 1
const IDLE_TTL_MS = 5_000
const MAX_USES = 30
const WARM_WORKER_HEAP_MB = 192
const idle = new Map<string, Array<IdleEntry>>()
const uses = new WeakMap<Worker, number>()

const park = (key: string, worker: Worker) => {
  let list = idle.get(key)
  if (!list) idle.set(key, (list = []))
  if (list.length >= MAX_IDLE_PER_KEY) {
    void worker.terminate()
    return
  }
  worker.unref()
  const entry: IdleEntry = {
    worker,
    timer: setTimeout(() => {
      const current = idle.get(key)
      if (!current) return
      const index = current.indexOf(entry)
      if (index >= 0) current.splice(index, 1)
      void worker.terminate()
    }, IDLE_TTL_MS)
  }
  entry.timer.unref()
  list.push(entry)
}

const take = (key: string): Worker | undefined => {
  const entry = idle.get(key)?.pop()
  if (!entry) return undefined
  clearTimeout(entry.timer)
  return entry.worker
}

class PooledWorkerProxy extends EventEmitter {
  readonly #port: import("node:worker_threads").MessagePort
  readonly #worker: Worker
  #done = false

  constructor(key: string, worker: Worker, workerData: Record<string, unknown>) {
    super()
    this.#worker = worker
    const { port1, port2 } = new MessageChannel()
    this.#port = port1
    port1.on("message", (message) => this.emit("message", message))
    port1.on("messageerror", (error) => this.emit("messageerror", error))

    const onControl = (message: { readonly released?: boolean; readonly error?: string }) => {
      if (!message?.released || this.#done) return
      this.#done = true
      cleanup()
      port1.close()
      const count = (uses.get(worker) ?? 0) + 1
      uses.set(worker, count)
      if (message.error === undefined && count < MAX_USES) {
        park(key, worker)
      } else {
        void worker.terminate()
      }
      this.emit("exit", 0)
    }
    const onError = (error: Error) => {
      if (this.#done) return
      this.#done = true
      cleanup()
      port1.close()
      this.emit("error", error)
    }
    const onExit = (code: number) => {
      if (this.#done) return
      this.#done = true
      cleanup()
      port1.close()
      this.emit("exit", code)
    }
    const cleanup = () => {
      worker.off("message", onControl)
      worker.off("error", onError)
      worker.off("exit", onExit)
    }

    worker.ref()
    worker.on("message", onControl)
    worker.on("error", onError)
    worker.on("exit", onExit)
    worker.postMessage({ port: port2, data: workerData }, [port2])
  }

  postMessage(message: unknown, transferList?: ReadonlyArray<Transferable>) {
    this.#port.postMessage(message, transferList as never)
  }

  terminate() {
    if (this.#done) return Promise.resolve(0)
    this.#done = true
    this.#port.close()
    return this.#worker.terminate()
  }
}

export const acquireWarmWorker = (
  entry: URL,
  workerData: Record<string, unknown>,
  resourceLimits?: ResourceLimits
): Worker => {
  const key = entry.href
  const worker =
    take(key) ??
    new Worker(entry, {
      workerData: { warmPool: true },
      name: entry.pathname.split("/").pop(),
      resourceLimits: resourceLimits ?? { maxOldGenerationSizeMb: WARM_WORKER_HEAP_MB }
    })
  return new PooledWorkerProxy(key, worker, workerData) as unknown as Worker
}
