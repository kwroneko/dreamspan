import { clearStImport } from "./st/import.mjs"
import { ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer as testPort } from "node:net"
import { resolve } from "node:path"
import { cookie, createServer, listening } from "./gate.mjs"
import { installEmbeddedHost } from "./packages/server/src/embeddedHost.ts"

const root = import.meta.dirname
const home = resolve(root, "..")
const state = resolve(home, "state")
const result = process.argv[2]
const origin = resolve(home, "origin")
const busy = resolve(home, "streaming")
const started = performance.now()
let streams = 0

function publish(file, text) {
  writeFileSync(file + ".tmp", text, { mode: 0o600 })
  renameSync(file + ".tmp", file)
}

// Reuse the WebView origin for IndexedDB draft recovery. Never load a URL until
// the private listener has bound successfully and published its own session.
async function preferredPort() {
  if (!existsSync(origin)) return "0"
  const port = Number(readFileSync(origin, "utf8"))
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return "0"
  return new Promise((resolve) => {
    const socket = testPort((client) => client.destroy())
    socket.once("error", () => resolve("0"))
    socket.listen(port, "127.0.0.1", () => socket.close(() => resolve(String(port))))
  })
}

// Android watches the existence of this file, never the request or reply.
// Marker failures must not break generation or strand a provider stream.
function mark(active) {
  try {
    if (active) writeFileSync(busy, "")
    else rmSync(busy, { force: true })
  } catch {
    console.warn("Could not update Android activity state")
  }
}

async function run() {
  await clearStImport()
  mkdirSync(state, { recursive: true, mode: 0o700 })
  process.chdir(root)
  mark(false)
  Object.assign(process.env, {
    HOME: state, TMPDIR: state, DATA_DIR: state,
    HOST: "127.0.0.1", PORT: await preferredPort(),
    AUTH_MODE: "proxy", AUTH_PROXY_HEADER: "remote-user",
    NODE_ENV: "production", DB_WORKERS: "bundle", DB_READERS: "1",
    FORMAT_WORKERS: "1", PLUGINS: "off", UPDATE_CHECK: "off",
    MCP_LOCAL_PROGRAMS: "off", HOST_FOLDERS: "", ALLOW_UNSANDBOXED_COMMANDS: "0"
  })
  // Workspaces must resolve outside node_modules for Node's TypeScript loader.
  mkdirSync("node_modules/@dreamspan", { recursive: true })
  for (const name of ["shared", "server", "plugin-api"]) {
    const path = "node_modules/@dreamspan/" + name
    if (!existsSync(path)) symlinkSync("../../packages/" + name, path)
  }
  ChildProcess.prototype.spawn = () => { throw Error("Host commands are unavailable on Android") }
  installEmbeddedHost({
    createServer,
    beginStream() {
      if (++streams === 1) mark(true)
      return () => { if (--streams === 0) mark(false) }
    }
  })
  await import("./packages/server/src/main.ts")
  const port = await listening.promise
  publish(origin, String(port))
  publish(result, [port, cookie, Math.round(performance.now() - started)].join("\n"))
}

run().catch((error) => {
  publish(result, "Could not start the local server")
  if (process.platform !== "android") console.error(error)
  process.exitCode = 1
})
