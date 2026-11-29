import { createHash } from "node:crypto"
// JavaScript git only: no git executable, hooks, filters, package manager or lifecycle scripts.
import fs, { type BigIntStats } from "node:fs"
import { lstat, mkdir, opendir, readdir, readFile, realpath, writeFile, rm } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import git from "isomorphic-git"
import { Schema } from "effect"
import { PluginCommit, PluginId, PluginManifest, settingDeclarationShapeProblem } from "@dreamspan/shared/plugins.ts"

export const limits = { file: 512 * 1024, bytes: 8 * 1024 * 1024, files: 256, directories: 512, depth: 24 }
export const validPath = (path: string) => {
  if (
    !path ||
    !path.isWellFormed() ||
    path.length > 240 ||
    path.includes("\\") ||
    path.includes("\0") ||
    path !== path.normalize("NFC") ||
    path.startsWith("/") ||
    path.split("/").some((p) => !p || p === "." || p === ".." || p.toLowerCase() === ".git") ||
    /[:\x00-\x1f]/.test(path)
  )
    throw new Error("Invalid plugin path")
  return path
}
export const pluginFolder = (dataDir: string, owner: string, id: string) => {
  Schema.decodeUnknownSync(PluginId)(id)
  if (owner && !/^[a-zA-Z0-9-]{1,80}$/.test(owner)) throw new Error("Invalid plugin owner")
  return join(resolve(dataDir), "plugins", ...(owner ? ["users", owner] : ["instance"]), id)
}
/** Reject symbolic links in every parent, including DATA_DIR/plugins and .git. */
export const confined = async (base: string, path: string, create = false) => {
  const root = resolve(base)
  const target = resolve(path)
  if (!target.startsWith(root + sep) && target !== root) throw new Error("Invalid plugin path")
  if ((await realpath(root)) !== root) throw new Error("Plugin root must not be a symbolic link")
  const parts = target.slice(root.length).split(sep).filter(Boolean)
  let current = root
  for (const part of parts) {
    current = join(current, part)
    if (create) await mkdir(current, { recursive: true })
    const info = await lstat(current)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Plugin directory must be a real directory")
  }
  return target
}

export const diskFiles = async (folder: string): Promise<Map<string, Uint8Array>> => {
  const files = new Map<string, Uint8Array>()
  const portable = new Set<string>()
  let total = 0,
    directories = 0
  const visit = async (dir: string, prefix: string) => {
    if (++directories > limits.directories || prefix.split("/").length > limits.depth)
      throw new Error("Plugin directory limit exceeded")
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (prefix === "" && entry.name === ".git") {
        if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("Invalid git directory")
        continue
      }
      const path = validPath(prefix + entry.name)
      const folded = path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC")
      if (portable.has(folded)) throw new Error("Plugin path collision")
      portable.add(folded)
      if (entry.isSymbolicLink()) throw new Error("Plugin symbolic links are refused")
      if (entry.isDirectory()) {
        await visit(join(dir, entry.name), path + "/")
        continue
      }
      const stat = await lstat(join(dir, entry.name))
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size > limits.file ||
        total + stat.size > limits.bytes ||
        files.size >= limits.files
      )
        throw new Error("Plugin size limit exceeded")
      total += stat.size
      files.set(path, await readFile(join(dir, entry.name)))
    }
  }
  await visit(folder, "")
  if (files.has(".gitmodules")) throw new Error("Plugin submodules are refused")
  return files
}
/** Collect only as many names as the caller's traversal can accept, in stable order. */
export const boundedPluginEntries = async (dir: string, remaining: number, limitError: string) => {
  const names: string[] = []
  for await (const entry of await opendir(dir)) {
    if (names.length >= remaining) throw new Error(limitError)
    names.push(entry.name)
  }
  return names.sort()
}

export const safeGit = async (folder: string, stamp?: (path: string, info: BigIntStats) => void) => {
  const root = join(folder, ".git")
  const metadata = await lstat(root, { bigint: true })
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("Git metadata links are refused")
  const maxEntries = 4096
  const limitError = "Git metadata limit exceeded"
  let count = 0,
    bytes = 0n
  const visit = async (dir: string, depth: number, info: BigIntStats) => {
    if (depth > 16 || ++count > maxEntries) throw new Error(limitError)
    stamp?.(dir, info)
    const names = await boundedPluginEntries(dir, maxEntries - count, limitError)
    count += names.length
    for (const name of names) {
      const path = join(dir, name)
      const entry = await lstat(path, { bigint: true })
      if (entry.isSymbolicLink()) throw new Error("Git metadata links are refused")
      if (entry.isDirectory()) await visit(path, depth + 1, entry)
      else {
        bytes += entry.size
        if (!entry.isFile() || entry.nlink !== 1n || entry.size > 32n * 1024n * 1024n || bytes > 128n * 1024n * 1024n)
          throw new Error("Git metadata size limit exceeded")
        stamp?.(path, entry)
      }
    }
  }
  await visit(root, 0, metadata)
}
const verifyObject = async (folder: string, oid: string) => {
  const raw = await git.readObject({ fs, dir: folder, oid, format: "content" })
  if (raw.format !== "content" || !(raw.object instanceof Uint8Array)) throw new Error("Invalid Git object")
  const hash = createHash("sha1").update(`${raw.type} ${raw.object.length}\0`).update(raw.object).digest("hex")
  if (hash !== oid) throw new Error("Git object differs from its pinned hash")
}
export const commitFiles = async (folder: string, commit: string) => {
  await safeGit(folder)
  Schema.decodeUnknownSync(PluginCommit)(commit)
  await verifyObject(folder, commit)
  const { commit: object } = await git.readCommit({ fs, dir: folder, oid: commit })
  const files = new Map<string, Uint8Array>()
  let total = 0,
    directories = 0
  const portable = new Set<string>()
  const visit = async (oid: string, prefix: string) => {
    if (++directories > limits.directories || prefix.split("/").length > limits.depth)
      throw new Error("Plugin directory limit exceeded")
    await verifyObject(folder, oid)
    const { tree } = await git.readTree({ fs, dir: folder, oid })
    for (const item of tree) {
      if (item.path.includes("/")) throw new Error("Invalid Git tree component")
      const path = validPath(prefix + item.path)
      const folded = path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC")
      if (portable.has(folded)) throw new Error("Plugin path collision")
      portable.add(folded)
      if (item.type === "tree") {
        await visit(item.oid, path + "/")
        continue
      }
      if (item.type !== "blob" || !["100644", "100755"].includes(item.mode))
        throw new Error("Plugin links and submodules are refused")
      // loose/packed blob expansion happens in the bounded check child, never the HTTP thread.
      await verifyObject(folder, item.oid)
      const { blob } = await git.readBlob({ fs, dir: folder, oid: item.oid })
      total += blob.length
      if (blob.length > limits.file || total > limits.bytes || files.size >= limits.files)
        throw new Error("Plugin size limit exceeded")
      files.set(path, blob)
    }
  }
  await visit(object.tree, "")
  if (files.has(".gitmodules")) throw new Error("Plugin submodules are refused")
  return files
}
export const sameTree = (a: Map<string, Uint8Array>, b: Map<string, Uint8Array>) =>
  a.size === b.size &&
  [...a].every(([key, value]) => {
    const other = b.get(key)
    return other !== undefined && Buffer.from(value).equals(other)
  })

/** A manifest whose settings declaration is malformed; the message is plain and safe to show. */
export class SettingsDeclarationError extends Error {}
/** Decodes a committed manifest, naming a malformed settings declaration instead of a schema error. */
export const decodeManifest = (raw: Uint8Array) => {
  const parsed: unknown = JSON.parse(Buffer.from(raw).toString("utf8"))
  const problem =
    typeof parsed === "object" && parsed !== null && "settings" in parsed
      ? settingDeclarationShapeProblem(parsed.settings)
      : null
  if (problem) throw new SettingsDeclarationError(problem)
  return Schema.decodeUnknownSync(PluginManifest)(parsed)
}
export const snapshot = async (
  dataDir: string,
  owner: string,
  id: string,
  commit: string,
  build?: string,
  working = false,
  historical = false
) => {
  const folder = await confined(dataDir, pluginFolder(dataDir, owner, id))
  await safeGit(folder)
  if (!working && !historical && (await git.resolveRef({ fs, dir: folder, ref: "HEAD" })) !== commit)
    throw new Error("Plugin HEAD differs from pinned commit")
  const tree = await commitFiles(folder, commit)
  if (!historical && !sameTree(tree, await diskFiles(folder)))
    throw new Error("Plugin working tree differs from pinned commit")
  if (build) {
    await confined(dataDir, build, true)
    for (const [path, contents] of tree) {
      await mkdir(join(build, path, ".."), { recursive: true })
      await writeFile(join(build, path), contents, { flag: "wx" })
    }
  }
  for (const reserved of ["server.mjs", "worker.mjs", "client.mjs", "worker-bridge.mjs", "check.json"])
    if (tree.has(reserved)) throw new Error("Reserved plugin build filename")
  const raw = tree.get("dreamspan-plugin.json")
  if (!raw) throw new Error("Missing plugin manifest")
  const manifest = decodeManifest(raw)
  if (manifest.id !== id) throw new Error("Plugin id does not match folder")
  for (const entry of [manifest.server, manifest.worker, manifest.client])
    if (entry && !tree.has(validPath(entry))) throw new Error("Missing plugin entry")
  return manifest
}
export const saveFiles = async (
  dataDir: string,
  owner: string,
  id: string,
  files: Readonly<Record<string, string>>,
  initial: boolean,
  message: string
) => {
  const folder = await confined(dataDir, pluginFolder(dataDir, owner, id), initial)
  if (initial) {
    if ((await readdir(folder)).length) throw new Error("Plugin already exists")
    await git.init({ fs, dir: folder, defaultBranch: "main" })
  }
  let total = 0
  if (Object.keys(files).length > limits.files) throw new Error("Plugin size limit exceeded")
  for (const [path, content] of Object.entries(files)) {
    validPath(path)
    total += Buffer.byteLength(content)
    if (Buffer.byteLength(content) > limits.file || total > limits.bytes) throw new Error("Plugin size limit exceeded")
    await confined(dataDir, join(folder, path, ".."), true)
    const target = join(folder, path)
    const stat = await lstat(target).catch(() => null)
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1))
      throw new Error("Plugin symbolic links are refused")
    await writeFile(target, content)
  }
  await safeGit(folder)
  const tree = await diskFiles(folder)
  for (const path of tree.keys()) await git.add({ fs, dir: folder, filepath: path })
  return git.commit({
    fs,
    dir: folder,
    message: message.slice(0, 1000),
    author: { name: "Plugin author", email: "plugin@localhost" }
  })
}
export const repoLog = async (folder: string) => {
  await safeGit(folder)
  return (await git.log({ fs, dir: folder, depth: 50 })).map((entry) => ({
    commit: entry.oid,
    message: entry.commit.message.slice(0, 1000)
  }))
}
export const repoDiff = async (folder: string, before: string, after: string) => {
  const a = await commitFiles(folder, before),
    b = await commitFiles(folder, after)
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((key) => !a.has(key) || !b.has(key) || !Buffer.from(a.get(key)!).equals(b.get(key)!))
    .sort()
}

/** Explicit rollback/update only. Preserve every commit under a branch before moving HEAD. */
export const checkoutCommit = async (dataDir: string, owner: string, id: string, commit: string) => {
  const folder = await confined(dataDir, pluginFolder(dataDir, owner, id))
  await safeGit(folder)
  const head = await git.resolveRef({ fs, dir: folder, ref: "HEAD" })
  const current = await diskFiles(folder)
  if (!sameTree(current, await commitFiles(folder, head))) throw new Error("Commit local changes before going back")
  const wanted = await commitFiles(folder, commit)
  await git.writeRef({ fs, dir: folder, ref: `refs/heads/saved-${head}`, value: head, force: true })
  for (const path of current.keys()) await rm(join(folder, path))
  for (const [path, bytes] of wanted) {
    await confined(dataDir, join(folder, path, ".."), true)
    await writeFile(join(folder, path), bytes, { flag: "wx" })
  }
  const branch = `refs/heads/enabled-${commit}`
  await git.writeRef({ fs, dir: folder, ref: branch, value: commit, force: true })
  await git.writeRef({ fs, dir: folder, ref: "HEAD", value: branch, symbolic: true, force: true })
}

export const readManifest = async (dataDir: string, folder: string) => {
  await confined(dataDir, folder)
  const file = join(folder, "dreamspan-plugin.json"),
    info = await lstat(file)
  if (!info.isFile() || info.isSymbolicLink() || info.size > limits.file) throw new Error("Invalid plugin manifest")
  return Schema.decodeUnknownSync(PluginManifest)(JSON.parse(await readFile(file, "utf8")))
}

/** Commit metadata only: never use the mutable working manifest as consent text. */
export const repoVersions = async (folder: string, extra: ReadonlyArray<string>) => {
  const log = await repoLog(folder)
  const commits = [...new Set([...log.map((v) => v.commit), ...extra])].slice(0, 100)
  return Promise.all(
    commits.map(async (commit) => {
      try {
        const files = await commitFiles(folder, commit)
        const raw = files.get("dreamspan-plugin.json")
        const message = log.find((v) => v.commit === commit)?.message ?? "Previously enabled version"
        try {
          return { commit, message, manifest: raw ? decodeManifest(raw) : null }
        } catch (error) {
          // Still listed, with the reason, so the person sees what to fix.
          if (error instanceof SettingsDeclarationError)
            return { commit, message, manifest: null, problem: error.message }
          throw error
        }
      } catch {
        return { commit, message: "Version unavailable", manifest: null }
      }
    })
  )
}

/** Display/authority metadata comes from Git objects, even when the working tree is dirty. */
export const repoInfo = async (folder: string, selected?: string) => {
  const log = await repoLog(folder)
  const commit = log[0]?.commit ?? null
  const version = selected ?? commit
  const raw = version ? (await commitFiles(folder, version)).get("dreamspan-plugin.json") : null
  const manifest = raw ? Schema.decodeUnknownSync(PluginManifest)(JSON.parse(Buffer.from(raw).toString("utf8"))) : null
  return { commit, manifest }
}
