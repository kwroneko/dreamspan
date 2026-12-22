// How a script's helper process starts: Node with no permissions but reading its own code, an
// environment of its own, and, where Linux's setpriv can add them, no network system calls and
// an end with the server's own. The guest has no way to reach any of this (guest.ts); these
// limits hold if the interpreter itself had a flaw.
import { spawn, type ChildProcess } from "node:child_process"
import { closeSync, existsSync, mkdtempSync, openSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { devNull, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import { checkNetworkFilter } from "../../plugins/checkNetwork.ts"
import { V8_STACK_KB } from "./protocol.ts"

const HELPER = fileURLToPath(new URL("./helper.ts", import.meta.url))
const SETPRIV = "/usr/bin/setpriv"
const PROBE_MS = 5000

/** What holds a helper besides the guest itself, most first. */
export type JavaScriptProtection = "network-filter" | "no-new-privileges" | "node-permissions"

const PROTECTION = {
  "network-filter": "Node's permissions, no new privileges and no network system calls",
  "no-new-privileges": "Node's permissions and no new privileges, but no filter for network system calls",
  "node-permissions": "Node's permissions only, which don't cover the network"
} as const satisfies Record<JavaScriptProtection, string>

interface Wrapper {
  readonly protection: JavaScriptProtection
  /** setpriv's, or undefined to start Node directly. */
  readonly args?: ReadonlyArray<string>
  /** An open, already deleted file, handed over as descriptor 3. */
  readonly filter?: number
}

/** For the operator's log. Never anything a script, a tool or the helper wrote. */
export const report = (level: "info" | "warning", message: string) =>
  void Effect.runFork(level === "info" ? Effect.logInfo(message) : Effect.logWarning(message))

/** An error's own short code, or its kind: safe to log. */
export const errorCode = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,60}$/.test(code) ? code : "unexpected error"
}

/** The server was short of something for a moment, which says nothing about what it supports. */
const passing = (error: unknown) =>
  ["EMFILE", "ENFILE", "EAGAIN", "ENOMEM", "ENOSPC", "EDQUOT", "EIO", "ETIMEDOUT"].includes(errorCode(error))

/** More than a spawn with three pipes takes. */
const SPAWN_DESCRIPTORS = 16

/**
 * Throws when a spawn could run out of descriptors halfway: Node then returns a child without
 * its pipes and never closes the ends it had opened. Call it right before spawning.
 */
const checkDescriptors = () => {
  const spare: Array<number> = []
  try {
    while (spare.length < SPAWN_DESCRIPTORS) spare.push(openSync(devNull, "r"))
  } finally {
    for (const descriptor of spare) closeSync(descriptor)
  }
}

/** Whether setpriv accepts this. Rejects when that couldn't be found out now. */
const works = (args: ReadonlyArray<string>, filter?: number): Promise<boolean> =>
  new Promise((resolve, reject) => {
    checkDescriptors()
    const child = spawn(SETPRIV, [...args, "/bin/true"], {
      stdio: ["ignore", "ignore", "ignore", ...(filter === undefined ? [] : [filter])]
    })
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      reject(Object.assign(new Error("setpriv didn't answer"), { code: "ETIMEDOUT" }))
    }, PROBE_MS)
    child.on("error", (error) => {
      clearTimeout(timer)
      if (passing(error)) reject(error)
      else resolve(false)
    })
    child.once("close", (code) => {
      clearTimeout(timer)
      if (code === null) reject(Object.assign(new Error("setpriv was killed"), { code: "EAGAIN" }))
      else resolve(code === 0)
    })
  })

const openFilter = (): number | undefined => {
  try {
    const bytes = checkNetworkFilter()
    const folder = mkdtempSync(join(tmpdir(), "dreamspan-js-"))
    const path = join(folder, "network.bpf")
    try {
      writeFileSync(path, bytes, { mode: 0o600 })
      return openSync(path, "r")
    } finally {
      // Not a recursive removal, which needs a descriptor: there may be none left.
      rmSync(path, { force: true })
      rmdirSync(folder)
    }
  } catch (error) {
    if (passing(error)) throw error
    return undefined
  }
}

/** The most setpriv can add here. Rejects rather than settle for less because of a passing shortage. */
const findWrapper = async (): Promise<Wrapper> => {
  if (process.platform !== "linux") return { protection: "node-permissions" }
  const plain = ["--no-new-privs", "--pdeathsig", "KILL"]
  const filter = openFilter()
  if (filter !== undefined) {
    let supported = false
    try {
      const args = [...plain, "--seccomp-filter", "/proc/self/fd/3"]
      supported = await works(args, filter)
      if (supported) return { protection: "network-filter", args, filter }
    } finally {
      if (!supported) closeSync(filter)
    }
  }
  return (await works(plain)) ? { protection: "no-new-privileges", args: plain } : { protection: "node-permissions" }
}

let wrapper: Promise<Wrapper> | undefined
/** Found once, and logged. A rejection isn't kept: the next caller tries again. */
const useWrapper = (): Promise<Wrapper> =>
  (wrapper ??= findWrapper().then(
    (found) => {
      const partial = process.platform === "linux" && found.protection !== "network-filter"
      report(partial ? "warning" : "info", `Agent JavaScript processes run with ${PROTECTION[found.protection]}`)
      return found
    },
    (error: unknown) => {
      wrapper = undefined
      throw error
    }
  ))

export const findProtection = async (): Promise<JavaScriptProtection> => (await useWrapper()).protection

/** A package's real folder as `from` finds it, and node_modules itself where that's a link to follow. */
const packageFolders = (name: string, from: NodeJS.Require) => {
  const modules = (from.resolve.paths(name) ?? []).find((path) => existsSync(join(path, name)))
  if (modules === undefined) throw Object.assign(new Error(`${name} isn't installed`), { code: "MODULE_NOT_FOUND" })
  const folder = realpathSync(join(modules, name))
  return folder === join(modules, name) ? [folder] : [folder, modules]
}

/** All the helper reads: its own folder and QuickJS's packages. */
const readable = () => {
  const require = createRequire(import.meta.url)
  const core = createRequire(require.resolve("quickjs-emscripten-core"))
  return new Set([
    dirname(HELPER),
    ...packageFolders("quickjs-emscripten-core", require),
    ...packageFolders("@jitl/quickjs-wasmfile-release-sync", require),
    ...packageFolders("@jitl/quickjs-ffi-types", core)
  ])
}

/**
 * A started process with its pipes, or a rejection that leaves nothing behind. Node reports most
 * failures later, as an "error" event that would end the server unheard, on a child that may have
 * no pipes at all.
 */
export const launchHelper = async (): Promise<ChildProcess> => {
  const outer = await useWrapper()
  const node = [
    "--permission",
    ...Array.from(readable(), (folder) => `--allow-fs-read=${join(folder, "/")}`),
    "--disallow-code-generation-from-strings",
    "--max-old-space-size=128",
    // For the helper itself, which drops large copies of text faster than V8 would collect them.
    "--expose-gc",
    `--stack-size=${V8_STACK_KB}`,
    "--disable-warning=ExperimentalWarning",
    HELPER
  ]
  const [command, args] = outer.args ? [SETPRIV, [...outer.args, process.execPath, ...node]] : [process.execPath, node]
  checkDescriptors()
  const child = spawn(command, args, {
    cwd: dirname(HELPER),
    // TZ: dates in a script don't depend on, or tell, where the server is.
    env: { LANG: "C", TZ: "UTC", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    stdio: ["pipe", "pipe", "pipe", ...(outer.filter === undefined ? [] : [outer.filter])],
    windowsHide: true
  })
  try {
    await new Promise<void>((resolve, reject) => {
      // Stays on: a later error, such as a kill that failed, isn't the server's either.
      child.on("error", reject)
      child.once("spawn", resolve)
    })
    return child
  } catch (error) {
    for (const stream of child.stdio ?? []) stream?.destroy()
    throw error
  }
}
