// Measures agent scripts' processes with synthetic work (spec/JAVASCRIPT.md §§5, 10 JS1): alone,
// together, queued, cancelled and after release, with the real runtime, catalog and libraries.
//
//   npm run measure:javascript                                     this checkout
//   npm run measure:javascript -- --image TAG --container-memory 1g   a local production image
//
// --memory-mb and --total-mb set the operator's limits; without them they're the defaults for the
// memory this process (or its container) has. Results, limits, cancellation and cleanup are
// checked and fail the run. Sizes and times are only printed. Memory is read while scripts wait in
// a tool call, so it doesn't depend on timing, and only from this process's own children.
// --image starts one container without network, data or published ports, and removes it.
// Only Node's own modules are imported here: the image has no scripts, so this file is mounted.
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import type { JavaScriptConfig } from "../src/agent/javascript/limits.ts"

const TIME_LIMIT_MS = 90_000
const MiB = 2 ** 20
const linux = process.platform === "linux"

const { values: options } = parseArgs({
  options: {
    app: { type: "string", default: fileURLToPath(new URL("../../../", import.meta.url)) },
    image: { type: "string" },
    "container-memory": { type: "string", default: "1g" },
    "memory-mb": { type: "string" },
    "total-mb": { type: "string" },
    /** Set by --image, inside the container. */
    contained: { type: "boolean", default: false }
  }
})

const requireThat = (ok: unknown, reason: string): void => {
  if (!ok) throw new Error(reason)
}

const runInImage = (image: string, memory: string): number => {
  const name = `dreamspan-measure-javascript-${randomUUID()}`
  const file = fileURLToPath(import.meta.url)
  const limits = (["memory-mb", "total-mb"] as const).flatMap((key) => {
    const value = options[key]
    return value === undefined ? [] : [`--${key}`, value]
  })
  try {
    const { status, error } = spawnSync(
      "docker",
      // prettier-ignore
      ["run", "--rm", "--pull", "never", "--name", name, "--network", "none", "--memory", memory, "--memory-swap", memory,
        "--mount", `type=bind,src=${dirname(file)},dst=/measure,readonly`, image,
        "node", "/measure/measure-javascript.ts", "--app", "/app", "--contained", ...limits],
      { stdio: "inherit", timeout: TIME_LIMIT_MS + 20_000 }
    )
    if (error) throw error
    return status ?? 1
  } finally {
    // Usually gone already; needed when the client was ended first.
    spawnSync("docker", ["rm", "-f", "-v", name], { stdio: "ignore" })
  }
}

interface Size {
  /** Now, and at most since the process started. */
  readonly resident: number
  readonly peak: number
  /** With pages shared between processes split among them, so these add up. */
  readonly share: number
}

const kib = (text: string, field: string) =>
  Number(new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? Number.NaN) * 1024

const sizeOf = (pid: number | "self"): Size => {
  const status = readFileSync(`/proc/${pid}/status`, "utf8")
  return {
    resident: kib(status, "VmRSS"),
    peak: kib(status, "VmHWM"),
    share: kib(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"), "Pss")
  }
}

/** This process's own children, from the kernel's list of them: no other process is looked at. */
const children = (): Array<number> =>
  readdirSync("/proc/self/task").flatMap((task) =>
    readFileSync(`/proc/self/task/${task}/children`, "utf8").split(" ").filter(Boolean).map(Number)
  )

const mib = (bytes: number) => `${Math.round(bytes / MiB)} MiB`
const say = (label: string, text: string) => console.log(`${label.padEnd(34)} ${text}`)
const pass = (label: string) => console.log(`PASS ${label}`)

const BOARD = 512
const PALETTE = 128
const IMAGE = 4096
const TERRAINS = ["grass", "stone", "water", "forest", "rubble"]
const paletteTile = (i: number) => ({ terrain: TERRAINS[i % 5]!, cost: 1 + (i % 3), blocked: i % 11 === 0 })

/** Map preparation: tiles read through a tool, then a room, a wall and statistics from `lib`. */
const TILES = `
const { data: palette } = await tools.board_palette({ size: ${PALETTE} })
const tiles = Array.from({ length: ${BOARD ** 2} }, (_, i) => {
  const x = i % ${BOARD}, y = Math.floor(i / ${BOARD})
  const { terrain, cost, blocked } = palette[(y % ${PALETTE}) * ${PALETTE} + (x % ${PALETTE})]
  return { x, y, terrain, cost, blocked }
})
const at = ([x, y]) => tiles[y * ${BOARD} + x]
const room = lib.geometry.disc({ center: [256, 256], radius: 200 })
for (const cell of room) at(cell).cost += 1
for (const cell of lib.geometry.line({ from: [0, 0], to: [511, 511] })) at(cell).blocked = true
const costs = lib.math.summary({ values: tiles.map((tile) => tile.cost) })
const blocked = tiles.filter((tile) => tile.blocked).map((tile) => [tile.x, tile.y])
const bounds = lib.geometry.bounds({ points: blocked })
const board = { tiles: tiles.length, room: room.length, cost: costs.sum, blocked: blocked.length, width: bounds.width }
`

/** Scratch space for two RGBA images: a gradient, a copy, and a disc drawn on the copy. */
const PIXELS = `
const side = ${IMAGE}
const row = new Uint8ClampedArray(side * 4)
for (let x = 0; x < side; x++) {
  const shade = Math.round(lib.math.remap({ value: x, from: [0, side - 1], to: [0, 255] }))
  row.set([shade, 255 - shade, 40, 255], x * 4)
}
const before = new Uint8ClampedArray(side * side * 4)
for (let y = 0; y < side; y++) before.set(row, y * row.length)
const after = before.slice()
const drawn = lib.geometry.disc({ center: [2048, 2048], radius: 200 })
for (const [x, y] of drawn) after[(y * side + x) * 4 + 2] = 200
let changed = 0
for (const [x, y] of drawn) {
  const i = (y * side + x) * 4 + 2
  if (before[i] === 40 && after[i] === 200) changed++
}
const pixels = { bytes: before.length + after.length, last: Array.from(after.slice(-4)), drawn: drawn.length, changed }
`

/** Worked out here without the libraries the scripts use. */
const expected = () => {
  let room = 0
  for (let y = -200; y <= 200; y++) for (let x = -200; x <= 200; x++) if (x * x + y * y <= 200 * 200) room++
  let cost = room
  let blocked = 0
  for (let y = 0; y < BOARD; y++)
    for (let x = 0; x < BOARD; x++) {
      const tile = paletteTile((y % PALETTE) * PALETTE + (x % PALETTE))
      cost += tile.cost
      if (tile.blocked || x === y) blocked++
    }
  return {
    board: { tiles: BOARD ** 2, room, cost, blocked, width: BOARD - 1 },
    pixels: { bytes: 2 * IMAGE ** 2 * 4, last: [255, 0, 40, 255], drawn: room, changed: room }
  }
}

const measure = async () => {
  const app = resolve(options.app)
  const source = join(app, "packages/server/src/agent/javascript")
  const load = <A>(name: string) => import(pathToFileURL(join(source, name)).href) as Promise<A>
  const [runtime, limits, admission, catalogs] = await Promise.all([
    load<typeof import("../src/agent/javascript/runtime.ts")>("runtime.ts"),
    load<typeof import("../src/agent/javascript/limits.ts")>("limits.ts"),
    load<typeof import("../src/agent/javascript/admission.ts")>("admission.ts"),
    load<typeof import("../src/agent/javascript/catalog.ts")>("catalog.ts")
  ])

  const set = (key: "memory-mb" | "total-mb") => (options[key] === undefined ? undefined : Number(options[key]))
  const server = limits.serverMemoryBytes()
  const memory = limits.fitMemory({ memoryMb: set("memory-mb"), totalMemoryMb: set("total-mb") }, server)
  if (!memory) throw new Error("These limits have no room for one script")
  const config: JavaScriptConfig = { ...memory, activeSeconds: 15 }
  const scriptBytes = config.memoryMb * MiB + limits.HELPER_OVERHEAD_BYTES
  const totalBytes = config.totalMemoryMb * MiB
  /** Enough to show several at once, without filling a large machine. */
  const total = Math.min(totalBytes, 4 * scriptBytes)
  const slots = Math.floor(total / scriptBytes)

  say("Platform", `${process.platform} ${process.arch}, Node ${process.version}`)
  say("Layout", options.contained ? "production image" : "checkout")
  say("Limits", `${config.memoryMb} MiB heap, ${config.totalMemoryMb} MiB for all scripts, ${slots} at once here`)

  // The helper and its WebAssembly file, as this layout has them.
  const ready = await runtime.javaScriptReadiness(config)
  if (!ready.available) throw new Error(ready.reason)
  const wasm = createRequire(join(source, "helper.ts")).resolve("@jitl/quickjs-wasmfile-release-sync/wasm")
  requireThat(existsSync(wasm), "the WebAssembly file is missing")
  requireThat(!relative(realpathSync(app), realpathSync(wasm)).startsWith(".."), "QuickJS isn't the layout's own")
  say("WebAssembly file", relative(app, wasm))
  say("Protection", ready.protection)
  const workers = join(app, "packages/server/dist/workers")
  const bundles = existsSync(workers) ? readdirSync(workers).filter((name) => name.endsWith(".mjs")) : []
  requireThat(!options.contained || bundles.length > 0, "the image has no worker bundles")
  for (const name of bundles)
    requireThat(!readFileSync(join(workers, name), "utf8").includes("quickjs"), `${name} has a copy of QuickJS`)
  pass(`helper and WebAssembly found and run; ${bundles.length} worker bundles don't carry them`)

  const catalog = catalogs.javaScriptCatalog({
    tools: ["board_palette", "checkpoint"].map((name) => ({
      name,
      description: `Synthetic ${name}.`,
      parameters: { type: "object", properties: { size: { type: "integer" } } },
      effect: "read" as const,
      label: name
    }))
  })
  const palette = Array.from({ length: PALETTE ** 2 }, (_, i) => paletteTile(i))
  const want = expected()

  /** A script that stops at `tools.checkpoint()` until `go`, with all it made still in its heap. */
  const start = (code: string, own: Partial<JavaScriptConfig> = {}) => {
    const stop = new AbortController()
    const reached = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const state = { waiting: false }
    const result = runtime.runJavaScript({
      config: { ...config, totalMemoryMb: total / MiB, ...own },
      code,
      bootstrap: catalog.bootstrap,
      names: catalog.tools.map(({ name }) => name),
      signal: stop.signal,
      call: async (name) => {
        if (name === "board_palette") return { data: palette }
        state.waiting = true
        reached.resolve()
        await gate.promise
        return {}
      }
    })
    return {
      result,
      state,
      stop: () => stop.abort(),
      go: () => gate.resolve(),
      /** Rejects when it ended instead. */
      reached: () =>
        Promise.race([
          reached.promise,
          result.then(({ error }) => Promise.reject(new Error(`a script ended before its checkpoint: ${error}`)))
        ])
    }
  }
  const same = (value: unknown, wanted: unknown, label: string) =>
    requireThat(JSON.stringify(value) === JSON.stringify(wanted), `${label}: wrong result ${JSON.stringify(value)}`)
  const mine = () => (linux ? children() : [])
  const sizes = () => mine().map(sizeOf)
  const sum = (all: ReadonlyArray<Size>, key: keyof Size) => all.reduce((bytes, size) => bytes + size[key], 0)
  const group = () => {
    if (!options.contained) return ""
    const read = (name: string) => readFileSync(`/sys/fs/cgroup/${name}`, "utf8")
    const anonymous = Number(/^anon (\d+)/m.exec(read("memory.stat"))?.[1])
    return `, container ${mib(anonymous)} without file cache`
  }
  const self = () => (linux ? `${mib(sizeOf("self").resident)} resident, this process alone${group()}` : "not measured")

  requireThat(mine().length === 0, "a process is left after the readiness check")
  say("No scripts, before", self())

  // One at a time.
  const roomy = config.memoryMb >= 192
  const alone = async (label: string, code: string, wanted: unknown) => {
    const started = performance.now()
    const script = start(`${code}\nawait tools.checkpoint()\nreturn ${wanted === null ? "null" : "result"}`)
    await script.reached()
    const elapsed = performance.now() - started
    const [size] = sizes()
    script.go()
    const { value, error } = await script.result
    requireThat(error === undefined, `${label}: ${error}`)
    same(value, wanted, label)
    if (size) requireThat(size.peak <= scriptBytes, `${label} took more than what's held for a script`)
    const shown = size ? `${mib(size.resident)} resident, ${mib(size.peak)} peak` : "memory not measured"
    say(label, `${shown}, ${(elapsed / 1000).toFixed(1)} s`)
  }
  await alone("Waiting, empty", "", null)
  await alone(`${BOARD} × ${BOARD} tiles`, `${TILES}\nconst result = board`, want.board)
  if (roomy) {
    await alone(`Two ${IMAGE} × ${IMAGE} RGBA images`, `${PIXELS}\nconst result = pixels`, want.pixels)
    await alone("Tiles and images", `${TILES}${PIXELS}\nconst result = { board, pixels }`, want)
  }
  const small = await start(`${PIXELS}\nreturn pixels`, { memoryMb: 64 }).result
  requireThat(small.error?.includes("out of memory (limit 64 MiB)"), `images in a 64 MiB heap: ${small.error}`)
  pass("the images end a script with a 64 MiB heap by a memory error")

  // All at once, with a queue.
  const tiles = () => ({
    want: want.board as unknown,
    ...start(`${TILES}\nawait tools.checkpoint()\nreturn board`)
  })
  const heavy = () =>
    roomy ? { want: want.pixels as unknown, ...start(`${PIXELS}\nawait tools.checkpoint()\nreturn pixels`) } : tiles()
  let most = 0
  let mostShared = 0
  const watch = setInterval(() => {
    // One may end between being listed and read.
    const now = mine().flatMap((pid) => {
      try {
        return [sizeOf(pid)]
      } catch {
        return []
      }
    })
    most = Math.max(most, now.length)
    mostShared = Math.max(mostShared, sum(now, "share"))
  }, 50)
  try {
    const running = Array.from({ length: slots }, (_, i) => (i % 2 === 0 ? heavy() : tiles()))
    const dropped = heavy()
    const looping = start("tools.checkpoint(); for (;;);")
    const last = heavy()
    await Promise.all(running.map(({ reached }) => reached()))
    const full = (label: string) => {
      if (!linux) return
      const all = sizes()
      requireThat(all.length === slots, `${label}: ${all.length} processes for ${slots} places`)
      requireThat(sum(all, "resident") <= total, `${label}: scripts take more than the total`)
      say(label, `${mib(sum(all, "resident"))} resident together, ${mib(sum(all, "share"))} counting shared once`)
    }
    const queued = [dropped, looping, last]
    requireThat(!queued.some(({ state }) => state.waiting), "a script ran beyond the total")
    full(`${slots} running, ${queued.length} queued`)
    say("Meanwhile", self())

    dropped.stop()
    const stopped = "The script was stopped"
    requireThat((await dropped.result).error === stopped, "a queued script wasn't stopped")
    requireThat(!looping.state.waiting, "stopping a queued script let another start")
    full("After stopping a queued one")

    running[0]!.stop()
    requireThat((await running[0]!.result).error === stopped, "a waiting script wasn't stopped")
    // Its call was sent just before the loop, so it's in the loop or about to be.
    await looping.reached()
    requireThat(!last.state.waiting, "a stopped script made room for two")
    full("After stopping one with data")

    looping.stop()
    requireThat((await looping.result).error === stopped, "a looping script wasn't stopped")
    await last.reached()
    full("After stopping one in a loop")

    const rest = [...running.slice(1), last]
    for (const script of rest) script.go()
    for (const script of rest) {
      const { value, error } = await script.result
      same(value ?? error, script.want, "a script beside others")
    }
  } finally {
    clearInterval(watch)
  }
  requireThat(most <= slots, "more processes than places at some time")
  if (linux) say("Most seen at any time", `${most} processes, ${mib(mostShared)} counting shared once`)
  pass("queue order, the total, and stopping a queued, a waiting and a looping script")

  requireThat(mine().length === 0, "a process is left")
  // Only granted when nothing at all is held any more.
  const signal = new AbortController().signal
  const everything = await admission.admit({ bytes: total, total, queueMs: 0, parent: undefined, signal })
  if (typeof everything === "string") throw new Error("some of the total is still held")
  everything.release()
  say("No scripts, after", self())
  if (options.contained) {
    const read = (name: string) => readFileSync(`/sys/fs/cgroup/${name}`, "utf8")
    say("Container's peak, with file cache", `${mib(Number(read("memory.peak")))} of ${mib(server)}`)
    requireThat(/^oom_kill 0$/m.test(read("memory.events")), "the container ran out of memory")
  }
  pass("no process left, and all of the total free again")
}

if (options.image !== undefined) process.exitCode = runInImage(options.image, options["container-memory"])
else {
  // Helpers end with this process, or by themselves once their pipe closes.
  const watchdog = setTimeout(() => {
    console.error(`FAIL not done after ${TIME_LIMIT_MS / 1000} s`)
    process.exit(1)
  }, TIME_LIMIT_MS)
  try {
    await measure()
  } catch (error) {
    console.error(`FAIL ${(error as Error).message}`)
    process.exit(1)
  } finally {
    clearTimeout(watchdog)
  }
}
