import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import { runNpm, setExitStatus } from "./child-process.mjs"

const cwd = fileURLToPath(new URL("../", import.meta.url))
const env = { ...process.env, MIMALLOC_ALLOW_THP: "0" }
const WORKSPACES = ["packages/shared", "packages/plugin-api", "packages/server", "packages/client"]

/**
 * Older supervised servers ran `npm ci` under `NODE_ENV=production` without `--include=dev`,
 * removing client build tools (`vite`, etc.) right before running this script. Restoring
 * missing workspace dependencies here lets those checkouts finish updating in one click.
 */
function hasMissingBuildDependencies() {
  if (!existsSync(join(cwd, "package-lock.json"))) return false
  for (const workspace of WORKSPACES) {
    const manifestPath = join(cwd, workspace, "package.json")
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    for (const section of ["dependencies", "devDependencies"]) {
      for (const name of Object.keys(manifest[section] ?? {})) {
        const segments = name.split("/")
        if (
          !existsSync(join(cwd, workspace, "node_modules", ...segments, "package.json")) &&
          !existsSync(join(cwd, "node_modules", ...segments, "package.json"))
        ) {
          return true
        }
      }
    }
  }
  return false
}

async function build() {
  if (hasMissingBuildDependencies()) {
    console.log("Installing missing build dependencies...")
    const install = await runNpm(["ci", "--include=dev"], { cwd, env })
    if (install.code !== 0 || install.interrupted) return install
  }
  for (const workspace of ["@dreamspan/client", "@dreamspan/server"]) {
    const result = await runNpm(["run", "build", "-w", workspace], { cwd, env })
    if (result.code !== 0 || result.interrupted) return result
  }
  return { code: 0, signal: null, interrupted: false }
}

try {
  setExitStatus(await build())
} catch (error) {
  console.error("Could not run the Dreamspan build. Make sure Node.js and npm are installed.", error.message)
  process.exitCode = 1
}
