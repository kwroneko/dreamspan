import { existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { Worker } from "node:worker_threads"
import { ChildProcess } from "node:child_process"
import { Socket } from "node:net"
import { once } from "node:events"
import { cookie, listening } from "./gate.mjs"

const started = performance.now()
const root = import.meta.dirname
const state = resolve(root, "../state")
const result = process.argv[2]
const measure = () => Math.round(process.memoryUsage.rss() / 1048576)
let step = "setup"
function publish(contents) {
  writeFileSync(result + ".tmp", contents, { mode: 0o600 })
  renameSync(result + ".tmp", result)
}

async function run() {
  mkdirSync(state, { recursive: true, mode: 0o700 })
  process.chdir(root)
  Object.assign(process.env, {
    HOME: state,
    TMPDIR: state,
    DATA_DIR: state,
    IMPORT_START_DIR: state,
    HOST: "127.0.0.1",
    PORT: "0",
    AUTH_MODE: "proxy",
    AUTH_PROXY_HEADER: "remote-user",
    NODE_ENV: "production",
    DB_WORKERS: "bundle",
    DB_READERS: "1",
    PLUGINS: "off",
    UPDATE_CHECK: "off",
    FAKE_CARD_SOURCE: "off",
    MCP_LOCAL_PROGRAMS: "off",
    HOST_FOLDERS: "",
    ALLOW_UNSANDBOXED_COMMANDS: "0"
  })
  // npm workspaces use symlinks. Type stripping is forbidden inside node_modules.
  mkdirSync("node_modules/@dreamspan", { recursive: true })
  for (const name of ["shared", "server", "plugin-api"]) {
    const path = "node_modules/@dreamspan/" + name
    if (!existsSync(path)) symlinkSync("../../packages/" + name, path)
  }
  ChildProcess.prototype.spawn = () => {
    throw Error("No host commands in this spike")
  }
  // Restrict Node's outbound TCP to its own listener. No provider, update or
  // archive service is needed, including on the very first boot.
  let port
  const connect = Socket.prototype.connect
  Socket.prototype.connect = function (...args) {
    const opts = Array.isArray(args[0]) ? args[0][0] : args[0]
    if (!port || opts?.host !== "127.0.0.1" || Number(opts.port) !== port) throw Error("Offline spike")
    return connect.apply(this, args)
  }

  step = "SQLite worker"
  const [code] = await once(new Worker(new URL("./sqlite.mjs", import.meta.url)), "exit")
  if (code) throw Error("FTS5 failed")
  step = "server"
  await import("./packages/server/src/main.ts")
  port = await listening.promise
  const idle = measure()
  const listenMs = Math.round(performance.now() - started)
  step = "probe"
  const { probe } = await import("./probe.mjs")
  const mode = await probe("http://127.0.0.1:" + port, state, (s) => {
    step = s
  })
  const ms = Math.round(performance.now() - started)
  const report = mode + " · FTS5 · " + listenMs + "/" + ms + " ms · RSS " + idle + "/" + measure() + " MiB"
  console.log(report)
  publish([port, cookie, report].join("\n"))
}

run().catch((error) => {
  publish("FAIL " + step)
  if (process.platform !== "android") console.error(error)
  process.exitCode = 1
})
