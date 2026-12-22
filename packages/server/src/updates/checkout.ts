import { execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { cp, mkdir, mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

export const git = (cwd: string, args: ReadonlyArray<string>, timeout = 5_000) =>
  new Promise<string>((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout,
        killSignal: "SIGKILL",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
        windowsHide: true
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout.trimEnd()))
    ).stdin?.end()
  })

export type RunNpm = (cwd: string, command: "ci" | "build") => Promise<void>

const bundledNpmCli = (execPath = process.execPath, platform = process.platform) => {
  const candidate =
    platform === "win32"
      ? join(dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js")
      : join(dirname(execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")
  return existsSync(candidate) ? candidate : undefined
}

export const runNpm = (cwd: string, command: "ci" | "build", env: NodeJS.ProcessEnv = process.env): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const envCli = env.npm_execpath
    const cli = envCli !== undefined && /(?:^|[/\\])npm-cli\.js$/.test(envCli) ? envCli : bundledNpmCli()
    const windows = process.platform === "win32"
    // Supervised servers run with NODE_ENV=production; npm ci omits devDependencies
    // (Vite and the client build toolchain) unless --include=dev is passed explicitly.
    const args = command === "ci" ? ["ci", "--include=dev"] : ["run", "build"]
    // The Windows shell sees only the fixed npm.cmd command and fixed arguments.
    const child = spawn(cli ? process.execPath : windows ? "npm.cmd" : "npm", cli ? [cli, ...args] : args, {
      cwd,
      env,
      shell: !cli && windows,
      stdio: "ignore",
      windowsHide: true
    })
    child.once("error", reject)
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("npm failed"))))
  })

/** Keep the generated files needed by the running server if a rebuild fails partway. */
export const backUpBuild = async (root: string) => {
  const backup = await mkdtemp(join(tmpdir(), "dreamspan-update-"))
  const outputs = ["packages/client/dist", "packages/server/dist/workers"]
  const existed = new Set<string>()
  const discard = () => rm(backup, { recursive: true, force: true }).catch(() => {})
  try {
    for (const output of outputs) {
      const present = await stat(join(root, output)).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false
          throw error
        }
      )
      if (!present) continue
      await cp(join(root, output), join(backup, output), { recursive: true })
      existed.add(output)
    }
  } catch (error) {
    await discard()
    throw error
  }
  return {
    discard,
    restore: async () => {
      for (const output of outputs) {
        const path = join(root, output)
        await rm(path, { recursive: true, force: true })
        if (existed.has(output)) {
          await mkdir(dirname(path), { recursive: true })
          await cp(join(backup, output), path, { recursive: true })
        }
      }
    }
  }
}
