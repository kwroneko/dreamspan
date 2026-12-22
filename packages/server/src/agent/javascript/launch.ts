// How a script's helper process starts: Node with no permissions but reading its own code, an
// environment of its own, and, where Linux's setpriv can add them, no network system calls and
// an end with the server's own. The guest has no way to reach any of this (guest.ts); these
// limits hold if the interpreter itself had a flaw.
import { execFile, spawn, type ChildProcess } from "node:child_process"
import { closeSync, existsSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { checkNetworkFilter } from "../../plugins/checkNetwork.ts"
import { V8_STACK_KB } from "./protocol.ts"

const HELPER = fileURLToPath(new URL("./helper.ts", import.meta.url))
const SETPRIV = "/usr/bin/setpriv"

interface Wrapper {
  readonly args: ReadonlyArray<string>
  /** An open, already deleted file, handed over as descriptor 3. */
  readonly filter?: number
}

const works = ({ args, filter }: Wrapper): Promise<boolean> =>
  new Promise((resolve) => {
    if (filter === undefined)
      return void execFile(SETPRIV, [...args, "/bin/true"], { timeout: 5000 }, (error) => resolve(error === null))
    const child = spawn(SETPRIV, [...args, "/bin/true"], { stdio: ["ignore", "ignore", "ignore", filter] })
    child.once("error", () => resolve(false))
    child.once("close", (code) => resolve(code === 0))
  })

const openFilter = (): number | undefined => {
  try {
    const bytes = checkNetworkFilter()
    const folder = mkdtempSync(join(tmpdir(), "dreamspan-js-"))
    try {
      const path = join(folder, "network.bpf")
      writeFileSync(path, bytes, { mode: 0o600 })
      return openSync(path, "r")
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  } catch {
    return undefined
  }
}

/** The most setpriv can add here, tried once. Undefined: start Node directly. */
const findWrapper = async (): Promise<Wrapper | undefined> => {
  if (process.platform !== "linux") return undefined
  const plain = ["--no-new-privs", "--pdeathsig", "KILL"]
  const filter = openFilter()
  if (filter !== undefined) {
    const full = { args: [...plain, "--seccomp-filter", "/proc/self/fd/3"], filter }
    if (await works(full)) return full
    closeSync(filter)
  }
  return (await works({ args: plain })) ? { args: plain } : undefined
}

/** A package's real folder as `from` finds it, and node_modules itself where that's a link to follow. */
const packageFolders = (name: string, from: NodeJS.Require) => {
  const modules = (from.resolve.paths(name) ?? []).find((path) => existsSync(join(path, name)))
  if (modules === undefined) throw new Error(`${name} isn't installed`)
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

let wrapper: Promise<Wrapper | undefined> | undefined

export const launchHelper = async (): Promise<ChildProcess> => {
  const outer = await (wrapper ??= findWrapper())
  const node = [
    "--permission",
    ...Array.from(readable(), (folder) => `--allow-fs-read=${join(folder, "/")}`),
    "--disallow-code-generation-from-strings",
    "--max-old-space-size=128",
    `--stack-size=${V8_STACK_KB}`,
    "--disable-warning=ExperimentalWarning",
    HELPER
  ]
  const [command, args] = outer ? [SETPRIV, [...outer.args, process.execPath, ...node]] : [process.execPath, node]
  return spawn(command, args, {
    cwd: dirname(HELPER),
    // TZ: dates in a script don't depend on, or tell, where the server is.
    env: { LANG: "C", TZ: "UTC", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    stdio: ["pipe", "pipe", "ignore", ...(outer?.filter === undefined ? [] : [outer.filter])],
    windowsHide: true
  })
}
