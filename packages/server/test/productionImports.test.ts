// Source, bundle and runtime-file closure of Docker's production entries. Computed references
// and data-volume reads require exact, explained reviews; missing files never disappear from
// the graph just because they are loaded only on a rarely used path.
import { readdirSync, existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync, realpathSync } from "node:fs"
import { isBuiltin } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, extname, join, relative, sep } from "node:path"
import ts from "typescript"
import { describe, expect, inject, it } from "vitest"
import { LOCAL_ENCODINGS } from "../src/importer/tokenizer.ts"

const root = realpathSync(join(import.meta.dirname, "../../.."))
const server = join(root, "packages/server")

/** Read entry maps from the build scripts so a newly added worker/entry joins the audit. */
const objectStrings = (file: string, name: string) => {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
  let entries: Array<[string, string]> | undefined
  const visit = (node: ts.Node) => {
    if (
      (ts.isVariableDeclaration(node) && node.name.getText(source) === name) ||
      (ts.isPropertyAssignment(node) && node.name.getText(source) === name)
    ) {
      let value = node.initializer
      if (value && ts.isAsExpression(value)) value = value.expression
      if (!value || !ts.isObjectLiteralExpression(value)) throw new Error(`Nonliteral entry map ${name}`)
      entries = value.properties.map((property) => {
        if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.initializer))
          throw new Error(`Nonliteral entry in ${name}`)
        return [property.name.getText(source).replace(/^"|"$/g, ""), property.initializer.text]
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (!entries) throw new Error(`Missing entry map ${name}`)
  return entries
}
const workers = objectStrings(join(server, "scripts/build-workers.ts"), "WORKERS")
const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8")
const command = JSON.parse(dockerfile.match(/^CMD (.+)$/m)![1]!) as Array<string>
if (command.length !== 2 || command[0] !== "node") throw new Error("Review the production CMD entry")
const ENTRIES = [
  join(root, command[1]!),
  ...workers.map(([, source]) => join(server, "src", source)),
  // Shipped and checked in the image, though no tool offers it yet (ARCHITECTURE.md "Agent JavaScript runtime").
  join(server, "src/agent/javascript/runtime.ts")
]
const pluginEntries = Object.values(
  JSON.parse(readFileSync(join(root, "packages/plugin-api/package.json"), "utf8")).exports as Record<string, string>
).map((source) => join(root, "packages/plugin-api", source))
const clientEntries = ["vite.config.ts", "vite.display.config.ts"]
  .flatMap((config) => objectStrings(join(root, "packages/client", config), "input"))
  .flatMap(([, source]) => {
    if (!source.endsWith(".html")) return [join(root, "packages/client", source)]
    const html = readFileSync(join(root, "packages/client", source), "utf8")
    return [...html.matchAll(/<script[^>]+src="([^"?]+)"/g)].map((match) => join(root, "packages/client", match[1]!))
  })

/** `.dockerignore`'s patterns, in order, as matchers on a repository-relative path (`!` re-includes). */
const dockerIgnore = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const negated = line.startsWith("!")
      const pattern = (negated ? line.slice(1) : line).replace(/^\/+|\/+$/g, "")
      const source = pattern
        .split("/")
        .map((part) =>
          part === "**"
            ? "(?:.*)"
            : part
                .replace(/[.+^${}()|[\]\\]/g, "\\$&")
                .replace(/\*/g, "[^/]*")
                .replace(/\?/g, "[^/]")
        )
        .join("/")
        .replace(/\(\?:\.\*\)\//g, "(?:.*/)?")
      // A pattern names a file or a directory, and a directory excludes everything under it.
      return { negated, pattern, test: new RegExp(`^${source}(?:/.*)?$`) }
    })

const excludedBy = (rules: ReturnType<typeof dockerIgnore>, path: string) => {
  let hit: string | null = null
  for (const rule of rules) if (rule.test.test(path)) hit = rule.negated ? null : rule.pattern
  return hit
}

const compilerOptions: ts.CompilerOptions = {
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  allowImportingTsExtensions: true,
  target: ts.ScriptTarget.ES2024
}

/** Inspect the whole AST: a rarely called path still belongs to the image. */
const references = (file: string, text = readFileSync(file, "utf8")) => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const fsBindings = new Set<string>(["readFile", "readFileSync", "readdir", "readdirSync", "createReadStream"])
  const fsNamespaces = new Set<string>()
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !/^(?:node:)?fs(?:\/promises)?$/.test(statement.moduleSpecifier.text)
    )
      continue
    if (statement.importClause?.name) fsNamespaces.add(statement.importClause.name.text)
    const bindings = statement.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings))
      for (const entry of bindings.elements)
        if (
          /^(readFile|readFileSync|readdir|readdirSync|open|opendir|createReadStream)$/.test(
            (entry.propertyName ?? entry.name).text
          )
        )
          fsBindings.add(entry.name.text)
    if (bindings && ts.isNamespaceImport(bindings)) fsNamespaces.add(bindings.name.text)
  }
  const imports: Array<{ specifier: string; dynamic: boolean; condition?: string; handled?: boolean }> = []
  const computed: Array<string> = []
  const reads: Array<string> = []
  const urls: Array<string> = []
  const literal = (node: ts.Node | undefined): node is ts.StringLiteralLike =>
    node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const onlyTypes =
        clause?.isTypeOnly ||
        (clause &&
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((element) => element.isTypeOnly))
      if (!onlyTypes && literal(node.moduleSpecifier))
        imports.push({ specifier: node.moduleSpecifier.text, dynamic: false })
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && literal(node.moduleSpecifier)) {
      const onlyTypes =
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((element) => element.isTypeOnly)
      if (!onlyTypes) imports.push({ specifier: node.moduleSpecifier.text, dynamic: false })
    } else if (ts.isCallExpression(node)) {
      const name = node.expression.getText(source)
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        name === "require" ||
        name.endsWith(".glob") ||
        name.endsWith(".globEager")
      ) {
        if (
          (node.expression.kind === ts.SyntaxKind.ImportKeyword || name === "require") &&
          literal(node.arguments[0])
        ) {
          let condition: string | undefined
          let handled = false
          for (let parent: ts.Node | undefined = node.parent; parent; parent = parent.parent) {
            if (ts.isConditionalExpression(parent)) condition = parent.condition.getText(source)
            if (ts.isCallExpression(parent) && parent.expression.getText(source) === "Effect.tryPromise") handled = true
          }
          imports.push({
            specifier: node.arguments[0].text,
            dynamic: node.expression.kind === ts.SyntaxKind.ImportKeyword,
            ...(condition === undefined ? {} : { condition }),
            handled
          })
        } else computed.push(node.getText(source))
      }
      if (
        fsBindings.has(name) ||
        (ts.isPropertyAccessExpression(node.expression) &&
          fsNamespaces.has(node.expression.expression.getText(source)) &&
          /^(readFile|readFileSync|readdir|readdirSync|open|opendir|createReadStream)$/.test(node.expression.name.text))
      )
        reads.push(node.getText(source).replace(/\s+/g, " "))
    } else if (
      ts.isNewExpression(node) &&
      node.expression.getText(source) === "Worker" &&
      node.arguments?.[0] &&
      !(
        ts.isNewExpression(node.arguments[0]) &&
        node.arguments[0].expression.getText(source) === "URL" &&
        node.arguments[0].arguments?.[1]?.getText(source) === "import.meta.url"
      )
    ) {
      computed.push(`worker(${node.arguments[0].getText(source)})`)
    } else if (
      ts.isNewExpression(node) &&
      node.expression.getText(source) === "URL" &&
      node.arguments?.[1]?.getText(source) === "import.meta.url"
    ) {
      if (literal(node.arguments[0])) urls.push(node.arguments[0].text)
      else computed.push(node.getText(source))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { imports, computed, reads, urls }
}
const staticImports = (file: string) => references(file).imports.map((entry) => entry.specifier)

/**
 * A build-context source with `*` in its last component only (`spec/*.md`), as the files of the
 * repository it names, sorted; a source without one as itself.
 */
const expandSource = (source: string, line: string, base = root) => {
  if (!source.includes("*")) return [source]
  const folder = dirname(source)
  const pattern = basename(source)
  if (folder.includes("*") || pattern === "*" || source.startsWith("/")) throw new Error(`Unsupported COPY: ${line}`)
  const matcher = new RegExp(`^${pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`)
  const names = readdirSync(join(base, folder), { withFileTypes: true })
    .filter((entry) => entry.isFile() && matcher.test(entry.name))
    .map((entry) => join(folder, entry.name))
    .sort()
  if (names.length === 0) throw new Error(`COPY matches nothing: ${line}`)
  return names
}

/**
 * What a stage gathers into a root folder with `cp -a --parents <paths> /<folder>`: the paths as
 * relative to the stage's working directory, globs in a last component expanded like a COPY's.
 * `context` says the stage copied the whole build context first (`COPY . .`), so a gathered path
 * that isn't a build output is the repository's own file, subject to `.dockerignore`.
 */
const gathered = (stageText: string, folder: string, base: string) => {
  const commands = stageText.replace(/\\\n/g, " ")
  const paths = [...commands.matchAll(/cp -a --parents ((?:[^\s&;|]+\s+)+?)(\/[^\s&;|]+)(?=\s|$)/g)]
    .filter((match) => match[2]!.replace(/\/$/, "") === folder)
    .flatMap((match) => match[1]!.trim().split(/\s+/))
  if (paths.some((path) => path.startsWith("/") || path.startsWith("-") || /[\[\]?$]/.test(path)))
    throw new Error(`Unsupported gather into ${folder}`)
  const context = /^COPY \. \.$/m.test(stageText)
  return { paths: paths.flatMap((path) => expandSource(path, `cp into ${folder}`, base)), context }
}

/**
 * Final-stage COPY contract. Reject unsupported syntax rather than silently guessing: a `*` in a
 * build-context source's last component is expanded against the repository (Docker's own glob
 * for that case); `?`, `[`, `$`, JSON form and globs elsewhere are refused. A COPY of a root
 * folder another stage gathered with `cp -a --parents` stands for the gathered paths.
 */
const imageCopies = (text: string, base = root) => {
  const parts = text.split(/^(FROM .+)$/m)
  const stages = new Map<string, string>()
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const name = /\sAS\s+(\S+)\s*$/i.exec(parts[i]!)?.[1]
    if (name) stages.set(name, parts[i + 1]!)
  }
  const final = parts.at(-1)!
  return final
    .split("\n")
    .filter((line) => line.startsWith("COPY "))
    .flatMap((line): Array<{ stage: string | null; source: string; destination: string; context?: true }> => {
      const words = line.split(/\s+/).slice(1)
      const stage = words[0]?.startsWith("--from=") ? words.shift()!.slice(7) : null
      if (words.length < 2 || words.some((word) => /[\[\]?$]/.test(word))) throw new Error(`Unsupported COPY: ${line}`)
      const destination = words.pop()!.replace(/^\.\//, "").replace(/\/$/, "") || "."
      if (destination.includes("*") || (stage !== null && words.some((word) => word.includes("*"))))
        throw new Error(`Unsupported COPY: ${line}`)
      return words.flatMap((word) => {
        const folder = word.replace(/\/$/, "")
        const from = stage === null ? undefined : stages.get(stage)
        if (from !== undefined && /^\/[^/]+$/.test(folder) && folder !== "/app") {
          const { paths, context } = gathered(from, folder, base)
          if (paths.length === 0) throw new Error(`COPY of a folder nothing is gathered into: ${line}`)
          return paths.map((path) => ({
            stage,
            source: path,
            destination: destination === "." ? path : join(destination, path),
            ...(context ? { context: true as const } : {})
          }))
        }
        return expandSource(word, line, base).map((source) => ({
          stage,
          source: source.replace(/^\/app\//, "").replace(/\/$/, ""),
          destination
        }))
      })
    })
}
const copies = imageCopies(dockerfile)
const copiedBy = (path: string, built: boolean, set = copies) =>
  set.some((copy) => {
    if (
      // A repository file comes from the build context, directly or gathered by the build stage.
      (built ? copy.stage !== "build" : copy.stage !== null && !copy.context) ||
      !(path === copy.source || path.startsWith(copy.source + "/"))
    )
      return false
    // COPY of a directory copies its contents; a file may name its directory as destination.
    const destination =
      extname(copy.source) && [".", dirname(copy.source)].includes(copy.destination)
        ? join(copy.destination, basename(copy.source))
        : copy.destination
    return destination === copy.source
  })
const copied = (path: string, built = false) => copiedBy(path, built)

// Exact, reviewed exceptions, never a blanket skip of dynamic imports. Development files
// are absent from the image and both loaders turn a missing module into a plain startup error.
const developmentImports = new Set(["./dev/fakeCardSource.ts", "./dev/fakeSavedMedia.ts"])
const computedReviews: Record<string, string> = {
  "packages/client/src/displayPlugin.worker.ts: import(/* @vite-ignore */ job.url)":
    "Only canonical same-origin enabled-commit client URLs from the parent host; the worker independently validates their entire path. Content, source files, queries, hashes and off-origin URLs cannot select code. The existing authenticated asset gate rechecks the approved pin and bytes.",
  "packages/client/src/plugins.tsx: import(/* @vite-ignore */ url)":
    "Canonical same-origin checked client module URLs built only from authenticated enabled-commit descriptors; no content or arbitrary caller import path.",
  "packages/server/src/plugins/Host.ts: import(server!)":
    "Only explicit admin-enabled executable bytes captured from process-attested, hash-verified approved artifacts as a data URL; no mutable file path is imported.",
  "packages/server/src/plugins/probeChild.ts: import(pathToFileURL(join(folder, `${side}.mjs`)).href)":
    "Checked synthetic/admin-authorized server and worker bundles, in a bounded clean-environment permission child.",

  "packages/server/src/db/Database.ts: worker(entry)":
    "The source writer/reader/formats URLs and stamped bundle entries, checked by this graph and the bundle test.",
  "packages/server/src/assembler/modules.ts: import(source.module)":
    "Trusted registry module URLs supplied by installed code; no built-in external file.",
  "packages/server/src/importer/workerHandlers.ts: import(source.module)":
    "Trusted parser registry URLs; built-ins use the statically imported parser table.",
  "packages/server/src/db/stateModules.ts: import(source.module)":
    "Trusted state registry modules, never public RPC input.",
  "packages/server/src/db/stateModules.ts: import(snapshot.schemaModule)":
    "Effect schema URL supplied by the parent process.",
  "packages/server/src/importer/tokenizer.ts: new URL(`./tokenizers/${encoding}.json.gz`, import.meta.url)":
    "Finite LOCAL_ENCODINGS assets, checked below in source and worker output."
}

/** Every filesystem read is classified; a new expression requires review. */
const readReviews: Record<string, { reason: string; expressions: Array<string> }> = {
  "packages/server/src/plugins/copy.ts": {
    reason:
      "Only the finite shipped-source catalog, matched by registry/id; validates all parents, excludes the configured data volume, refuses links and non-text/oversized files. base.path is matched to the catalog and never opened. Client src is copied by Docker for inert authenticated copies, never served as modules.",
    expressions: ["readFile(file)"]
  },
  "packages/server/src/plugins/reference.ts": {
    reason:
      "Shipped allowlisted agent/plugin/API source only; bounded index, confined non-link UTF-8 files, and finite API topic declarations, including credential-free macro context types. Source workspaces are included by final Docker COPY.",
    expressions: [
      "readdir(join(root, p), { withFileTypes: true })",
      'readFile(join(root, p), "utf8")',
      'readFile( join(root, "packages/plugin-api/src", (topic === "displayRules" ? "display" : doc.side) + ".ts"), "utf8" )',
      'readFile( join( root, topic === "stateKeys" ? "packages/shared/src/state.ts" : topic === "macroContext" ? "packages/shared/src/macros/context.ts" : "packages/shared/src/macros/registry.ts" ), "utf8" )'
    ]
  },
  "packages/server/src/plugins/authorRepo.ts": {
    reason:
      "Private operation journals and creation markers inside validated plugin Git metadata; no caller-selected journal paths, links or source execution. Directory listings detect an existing repository or its empty pre-intent metadata directory.",
    expressions: [
      'readFile(file, "utf8")',
      'readFile(join(journals, request.undo + ".json"), "utf8")',
      'readFile(marker, "utf8")',
      'readdir(join(folder, ".git"))',
      "readdir(folder)"
    ]
  },
  "packages/server/src/plugins/serve.ts": {
    reason:
      "The Vite build manifest shipped with the configured client dist; facade points only to a validated assets filename.",
    expressions: [
      'readFile( join( config.clientDist, path === "/plugin-display.mjs" ? ".vite/display-manifest.json" : ".vite/manifest.json" ), "utf8" )'
    ]
  },
  "packages/server/src/plugins/repoTask.ts": {
    reason:
      "Confined synthetic request/response files for bounded Git operations under DATA_DIR/plugins/.ops; no plugin code is evaluated.",
    expressions: ['readFile(response, "utf8")']
  },
  "packages/server/src/plugins/repoChild.ts": {
    reason:
      "Confined operation requests under DATA_DIR/plugins/.ops and checked-build sources matched to bounded approved Git blobs; confined parents and regular-file, link-count and exact-size checks precede each source read. No plugin code is evaluated.",
    expressions: ['readFile(join(folder, "request.json"), "utf8")', "readFile(file)"]
  },

  "packages/server/src/plugins/Host.ts": {
    reason:
      "Confined plugin repositories in the configured data volume; source/manifest size and symlink checks precede execution.",
    expressions: ["readdir(base)"]
  },
  "packages/server/src/plugins/check.ts": {
    reason:
      "Installed source/API closure and worker stamp hash, confined checked-plugin artifacts in the data volume, and lstat-only fingerprints of confined plugin .git and build folders (symbolic links are never followed).",
    expressions: [
      "readdir(dir, { withFileTypes: true })",
      "readFile(file)",
      'readFile(join(root, "package-lock.json"))',
      'readFile(join(root, "packages/server/dist/workers/stamp.json"))',
      'readFile(join(staging, "check.json"), "utf8")',
      'readFile(join(build, "check.json"))',
      'readFile(reportFile, "utf8")',
      'readFile(file, "utf8")',
      'readFile(join(folder, "check.json"), "utf8")'
    ]
  },
  "packages/server/src/plugins/checkChild.ts": {
    reason:
      "Installed source/API closure and worker stamp hash, confined checked-plugin artifacts in the data volume, and lstat-only fingerprints of confined plugin .git and build folders (symbolic links are never followed).",
    expressions: [
      "readdir(dir, { withFileTypes: true })",
      "readdir(dir)",
      'readFile(join(previous, "check.json"), "utf8")',
      "readFile(path)",
      "readdir(folder)",
      "readFile(join(folder, file))"
    ]
  },
  "packages/server/src/plugins/processSupervisor.ts": {
    reason: "Only the checked child PID in /proc; sampled RSS limit, no process discovery.",
    expressions: ['readFile(`/proc/${child.pid}/status`, "utf8")']
  },
  "packages/server/src/agent/javascript/runtime.ts": {
    reason: "Only the script helper's own PID in /proc; sampled RSS limit, no process discovery.",
    expressions: ['readFile(`/proc/${child.pid}/status`, "utf8")']
  },
  "packages/server/src/plugins/repo.ts": {
    reason:
      "Confined plugin repositories and checked builds in the configured data volume. The bounded directory iterator lists entry names for Git metadata validation and build fingerprints. Source and manifest size and symlink checks precede execution.",
    expressions: [
      "readdir(dir, { withFileTypes: true })",
      "opendir(dir)",
      "readFile(join(dir, entry.name))",
      "readdir(folder)",
      'readFile(file, "utf8")'
    ]
  },

  "packages/server/src/server.ts": {
    reason: "Generated client build-id.json; final COPY includes the whole dist directory.",
    expressions: ['readFile(join(config.clientDist, "build-id.json"), "utf8")']
  },
  "packages/server/src/updates/service.ts": {
    reason:
      "Only the regular package-lock.json at the verified Git checkout root, before and after a supervised update.",
    expressions: ["readFile(path)"]
  },
  "packages/server/src/sources/CardSources.ts": {
    reason: "Thumbnails created in the configured data volume.",
    expressions: ["readFile(join(config.dataDir, thumb.value.path))"]
  },
  "packages/server/src/importer/thumbnail.ts": {
    reason: "Imported or generated media in the configured data volume.",
    expressions: ["readFile(original)", "readFile(join(input.dataDir, input.path))"]
  },
  "packages/server/src/importer/tokenizer.ts": {
    reason: "Vendored finite tokenizer set, copied beside the bundled formats worker; checked below.",
    expressions: ["readFile(new URL(`./tokenizers/${encoding}.json.gz`, import.meta.url))"]
  },
  "packages/server/src/api/savedMedia.ts": {
    reason: "Imported or generated media in the configured data volume.",
    expressions: ["readFile(file.path)"]
  },
  "packages/server/src/auth/Accounts.ts": {
    reason: "Operator-supplied ADMIN_PASSWORD_FILE, deliberately outside the image.",
    expressions: ['readFileSync(file, "utf8")']
  },
  "packages/server/src/importer/routes.ts": {
    reason: "Imported or generated media in the configured data volume.",
    expressions: ["readFile(join(config.dataDir, path))"]
  },
  "packages/server/src/secrets.ts": {
    reason: "Operator-supplied secret file or generated secret.key in the data volume.",
    expressions: ['readFileSync(path, "utf8")']
  },
  "packages/server/src/importer/mediaFiles.ts": {
    reason:
      "Imported or generated media in the configured data volume, and the private temporary file a copy is written to first.",
    expressions: ["readdir(path)", "readFile(join(dataDir, path))", 'open(temporary, "wx", 0o600)']
  },
  "packages/server/src/files/sendAttachments.ts": {
    reason:
      "The configured Files volume and private preparation directory, directory handles used for sync, and a server-created upload copy opened without following links.",
    expressions: [
      "open(path, constants.O_RDONLY | constants.O_DIRECTORY)",
      "readdir(staging)",
      "open(temporary, constants.O_RDONLY | constants.O_NOFOLLOW)"
    ]
  },
  "packages/server/src/sources/cache.ts": {
    reason: "Card-source cache entries and blobs created in the data volume.",
    expressions: [
      "readdir(dir)",
      "readFile(join(options.dataDir, blobPath(sha)))",
      "readdir(entriesDir)",
      'readFile(path, "utf8")',
      "readdir(blobsDir)"
    ]
  },
  "packages/server/src/db/workerStamp.ts": {
    reason: "Generated stamp.json and its listed sources; all source COPY paths checked below.",
    expressions: ["readFileSync(file)", 'readFileSync(file, "utf8")']
  },
  "packages/server/src/net/externalMedia.ts": {
    reason: "Approved media downloaded into the data volume.",
    expressions: ['open(path, "r")', 'open(path, "wx", 0o600)']
  },
  "packages/server/src/importer/stFolderDisk.ts": {
    reason: "Explicit user-selected import directory; synthetic fixtures only in tests.",
    expressions: [
      'open(file, "r")',
      "opendir(dir)",
      "readdir(folder)",
      "opendir(folder)",
      'open(join(root, path), "r")',
      "readFile(path)",
      "createReadStream(path, { highWaterMark: 1 << 20 })",
      'readFile(full, "utf8")'
    ]
  },

  "packages/server/src/files/safePath.ts": {
    reason:
      "An account's own files in the configured data volume, walked one component at a time through /proc/self/fd: folders open O_DIRECTORY|O_NOFOLLOW, the final file O_NOFOLLOW|O_NONBLOCK and refused unless regular, a write made under a fresh name and renamed over (FILES §1.1).",
    expressions: [
      "open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)",
      "open(at(dir, name), O_RDONLY | O_DIRECTORY | O_NOFOLLOW)",
      "open(at(dir, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK)",
      "open(at(dir, temporary), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, existing?.mode ?? 0o644)",
      "readdir(`/proc/self/fd/${sub.fd}`)",
      "readdir(`/proc/self/fd/${dir.fd}`)"
    ]
  },
  "packages/server/src/files/routes.ts": {
    reason:
      "The file manager's routes over that same no-follow walk: a file's bytes for a Range download (a link is refused) and an upload's fresh temporary name inside the folder already opened (FILES §1.1, §8.1).",
    expressions: [
      "open(at(dir, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK)",
      "open(at(dir, segments.at(-1)!), O_RDONLY | O_NOFOLLOW | O_NONBLOCK)",
      "open(at(dir, temporary), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o644)",
      // A copied attachment's temporary file and a saved file's path: user data in the data volume.
      "readFile(copied.temporary)",
      "open(join(config.dataDir, file.path), O_RDONLY | O_NOFOLLOW)",
      // A kept version's bytes (Versions dialog): its media path is the server's own content hash name.
      "readFile(join(config.dataDir, version.mediaPath!))"
    ]
  },
  "packages/server/src/files/commandOutput.ts": {
    reason:
      "Commands' kept output in the configured data volume (DATA_DIR/command-output/<user>/cmd_<16 hex>.log, FILES §5.1): a fresh file of this server's own naming created exclusively 0600, read back by the account's own id (checked as cmd_ + hex), and the per-account folders listed for the daily prune. Never a path from a command or the model.",
    expressions: ['open(path, "wx", 0o600)', 'open(path, "r")', 'open(path, "r")', "readdir(base)", "readdir(folder)"]
  },
  "packages/server/src/files/appSource.ts": {
    reason:
      "The app's own shipped source (spec/*.md, ARCHITECTURE.md, README.md and the package sources the final Docker COPY includes, FILES §3.6): walked from the app's root, skipping the data folder, each entry lstat'ed and only regular text files up to the size cap read, copied into the data volume's /app-source copy; older copies' folder names read to remove them.",
    expressions: ["readdir(join(root, folder), { withFileTypes: true })", "readFile(join(root, path))", "readdir(base)"]
  },
  "packages/server/src/files/hostFolders.ts": {
    reason:
      "An admin's listing of operator-allowed HOST_FOLDERS roots (FILES §3.7): only a path the check accepted (its real path under a configured root, no link, not overlapping the app's data, code or secrets) has its subfolder names listed; no file content is read.",
    expressions: ["readdir(path, { withFileTypes: true })"]
  },
  "packages/server/src/files/bin.ts": {
    reason:
      "The account's own bin folders in the configured data volume (filesDir/.bin/<user>/<item>): opened O_DIRECTORY|O_NOFOLLOW, listed through /proc/self/fd of the opened handle, and the per-account folder names read for the expiry sweep (FILES bin). User data only.",
    expressions: [
      "open(binRoot(userId), O_RDONLY | O_DIRECTORY | O_NOFOLLOW)",
      "open(at(bin, itemId), O_RDONLY | O_DIRECTORY | O_NOFOLLOW)",
      "readdir(join(deps.filesDir, BIN_FOLDER))",
      "open(binRoot(user), O_RDONLY | O_DIRECTORY | O_NOFOLLOW)",
      "readdir(`/proc/self/fd/${bin.fd}`)"
    ]
  },
  "packages/server/src/files/quota.ts": {
    reason:
      "The account's Files and home folders walked for its usage (FILES §1.2): each entry is lstat'ed first, each inode counted once, and a folder's own names are read to walk it.",
    expressions: ["readdir(path)", "readdir(bin)", "readdir(folder)"]
  },
  "packages/server/src/agent/tools/files.ts": {
    reason:
      "A file undo's earlier content, from the file-version store in the configured data volume; the stored media path is checked against the store's own paths first (FILES §7.1). Reset lists the account's own home folder through the descriptor the no-follow walk opened (/proc/self/fd), to remove its entries.",
    expressions: ["readFile(join(deps.dataDir, version.mediaPath!))", "readdir(`/proc/self/fd/${dir.fd}`)"]
  },
  "packages/server/src/sandbox/linuxBwrap.ts": {
    reason:
      "Command sandbox setup (FILES §5.1): the host's /etc names to bind read-only, this server's own run folders under the temporary directory to sweep, and the args and seccomp files this process just wrote, reopened to hand bubblewrap their descriptors.",
    expressions: ['readdirSync("/etc")', "readdir(root)", 'open(path, "r")', 'open(join(runDir, "seccomp.bpf"), "r")']
  },
  "packages/server/src/sandbox/cgroupLimits.ts": {
    reason:
      "The command's own cgroup folder outside the data volume: which controllers it was delegated and whether memory.events records the memory cap stopping the command (FILES §5.1).",
    expressions: [
      'readFile(join(dir, "cgroup.subtree_control"), "utf8")',
      'readFile(join(dir, "memory.events"), "utf8")'
    ]
  }
}

const packageName = (specifier: string) =>
  specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]!

/** The packages production installs: every workspace's and the root's `dependencies`. */
const productionPackages = (client = false) => {
  const names = new Set<string>()
  for (const manifest of [
    "package.json",
    "packages/shared/package.json",
    "packages/plugin-api/package.json",
    client ? "packages/client/package.json" : "packages/server/package.json"
  ]) {
    const json = JSON.parse(readFileSync(join(root, manifest), "utf8")) as {
      name?: string
      dependencies?: Record<string, string>
    }
    if (json.name) names.add(json.name)
    for (const name of Object.keys(json.dependencies ?? {})) names.add(name)
  }
  return names
}

/** Walks the runtime import graph from the entries; each problem names the importing chain's last step. */
const productionImportProblems = (
  entries: ReadonlyArray<string>,
  ignoreText: string,
  client = false,
  copyText?: string
) => {
  const included = copyText === undefined ? copied : (path: string) => copiedBy(path, false, imageCopies(copyText))
  const rules = dockerIgnore(ignoreText)
  const installed = productionPackages(client)
  const host = ts.createCompilerHost(compilerOptions)
  const problems: Array<string> = []
  const seen = new Set<string>()
  const queue = entries.map((entry) => ({ file: realpathSync(entry), from: "(entry)" }))
  while (queue.length > 0) {
    const { file, from } = queue.shift()!
    if (seen.has(file)) continue
    seen.add(file)
    const path = relative(root, file).split(sep).join("/")
    const excluded = excludedBy(rules, path)
    if (excluded !== null) {
      problems.push(`${path} (excluded by .dockerignore "${excluded}") is imported by ${from}`)
      continue
    }
    if (!client && !included(path)) problems.push(`${path} is not in the final Docker COPY set`)
    const refs = references(file)
    for (const expression of refs.reads) {
      if (!readReviews[path]?.expressions.includes(expression))
        problems.push(`Unreviewed runtime read: ${path}: ${expression}`)
    }
    for (const expression of refs.computed) {
      if (!computedReviews[`${path}: ${expression}`])
        problems.push(`Unreviewed computed reference: ${path}: ${expression}`)
    }
    for (const asset of refs.urls) {
      const target = relative(root, join(file, "..", asset))
        .split(sep)
        .join("/")
      // Directory URLs select generated worker output or the stamp root; checked separately.
      if (["../../dist/workers", "../../../../"].includes(asset)) continue
      if (asset === "../../client/dist" && copied(target, true)) continue
      if (!client && (!included(target) || excludedBy(rules, target)))
        problems.push(`Missing runtime URL: ${target} from ${path}`)
      if (/\.[cm]?[jt]sx?$/.test(asset)) queue.push({ file: realpathSync(join(root, target)), from: path })
    }
    for (const { specifier, dynamic, condition, handled } of refs.imports) {
      if (path === "packages/server/src/runMain.ts" && dynamic && developmentImports.has(specifier)) {
        const expected = specifier.endsWith("fakeCardSource.ts")
          ? 'setup === "fake"'
          : 'process.env[serverEnvironment.FAKE_SAVED_MEDIA] === "on"'
        if (condition === expected && handled) continue
        problems.push(`Development import must stay conditional and handle failure: ${specifier}`)
      }
      if (isBuiltin(specifier)) continue
      const bare = !specifier.startsWith(".") && !specifier.startsWith("/")
      if (bare && !installed.has(packageName(specifier)))
        problems.push(`${specifier} is not a production dependency, imported by ${path}`)
      const clean = specifier.split("?")[0]!
      const asset = join(file, "..", clean)
      if (!bare && /\.(css|svg|png|woff2?|json|md)$/.test(clean)) {
        const target = relative(root, asset).split(sep).join("/")
        if (!existsSync(asset) || excludedBy(rules, target) || (!client && !included(target)))
          problems.push(`Missing asset: ${target}`)
        continue
      }
      // A Vite `?url` import of a package's file (pdf.js's worker): the file is served as an asset.
      if (bare && specifier.endsWith("?url")) {
        if (!existsSync(join(root, "node_modules", clean)))
          problems.push(`${specifier} doesn't resolve, imported by ${path}`)
        continue
      }
      const resolved = ts.resolveModuleName(specifier, file, compilerOptions, host).resolvedModule
      if (!resolved) {
        problems.push(`${specifier} doesn't resolve, imported by ${path}`)
        continue
      }
      const target = realpathSync(resolved.resolvedFileName)
      // Installed packages are copied whole from production node_modules; only our sources are walked.
      if (target.split(sep).includes("node_modules") || !target.startsWith(root + sep)) continue
      queue.push({ file: target, from: path })
    }
  }
  return { problems, modules: seen.size }
}

describe("production entries", () => {
  it("reach no module the image leaves out", () => {
    const { problems, modules } = productionImportProblems(
      [...ENTRIES, ...pluginEntries],
      readFileSync(join(root, ".dockerignore"), "utf8")
    )
    expect(modules).toBeGreaterThan(100)
    expect(problems).toEqual([])
  })

  it("walks the client entries, lazy panels and browser workers before bundling", () => {
    const { problems, modules } = productionImportProblems(
      clientEntries,
      readFileSync(join(root, ".dockerignore"), "utf8"),
      true
    )
    expect(modules).toBeGreaterThan(100)
    expect(problems).toEqual([])
  })

  it("reads .dockerignore's directory and glob patterns", () => {
    const rules = dockerIgnore("**/node_modules\n# note\npackages/server/src/dev\n**/*.db*\nspikes\n!spikes/keep\n")
    expect(excludedBy(rules, "packages/server/src/dev/fakeSavedMedia.ts")).toBe("packages/server/src/dev")
    expect(excludedBy(rules, "packages/server/src/devices.ts")).toBeNull()
    expect(excludedBy(rules, "a/node_modules/x/index.js")).toBe("**/node_modules")
    expect(excludedBy(rules, "node_modules/x/index.js")).toBe("**/node_modules")
    expect(excludedBy(rules, "data/app.db-wal")).toBe("**/*.db*")
    expect(excludedBy(rules, "spikes/a.ts")).toBe("spikes")
    expect(excludedBy(rules, "spikes/keep")).toBeNull()
  })

  it("flags a static import of an excluded module", () => {
    const { problems } = productionImportProblems(
      [join(server, "src/dev/runMain.ts")],
      readFileSync(join(root, ".dockerignore"), "utf8")
    )
    expect(problems[0]).toMatch(/^packages\/server\/src\/dev\/runMain\.ts \(excluded by \.dockerignore/)
  })
})

it("walks nested imports and ignores type-only re-exports", () => {
  const dir = mkdtempSync(join(tmpdir(), "rp-import-probe-"))
  try {
    const file = join(dir, "probe.ts")
    writeFileSync(
      file,
      `import "./side.ts"; export * from "./export.ts";
      export { type Only } from "./type.ts";
      async function run() { return import("./nested.ts") }
      if (enabled) void import("./conditional.ts")`
    )
    expect(staticImports(file)).toEqual(["./side.ts", "./export.ts", "./nested.ts", "./conditional.ts"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it("reports computed imports, globs, worker URLs and fs aliases instead of silently skipping", () => {
  const found = references(
    "probe.ts",
    `import { readFile as read } from "node:fs/promises";
    import type { Hidden } from "./hidden.ts";
    import { type AlsoHidden } from "./also-hidden.ts";
    import { type Hidden, shown } from "./shown.ts";
    export type * from "./hidden-export.ts";
    const worker = new Worker(new URL("./worker.ts", import.meta.url));
    const raw = import("./data.json", { with: { type: "json" } });
    void import(variable); import.meta.glob("./*.ts"); require(variable); new Worker(new URL(variable, base));
    read(new URL("./fixture.txt", import.meta.url));`
  )
  expect(found.imports.map((entry) => entry.specifier)).toEqual(["node:fs/promises", "./shown.ts", "./data.json"])
  expect(found.urls).toEqual(["./worker.ts", "./fixture.txt"])
  expect(found.computed).toEqual([
    "import(variable)",
    'import.meta.glob("./*.ts")',
    "require(variable)",
    "worker(new URL(variable, base))"
  ])
  expect(found.reads).toEqual(['read(new URL("./fixture.txt", import.meta.url))'])
})

it("fails for reachable files absent from the final COPY set", () => {
  const { problems } = productionImportProblems(
    [join(server, "src/main.ts")],
    "",
    false,
    "FROM node\nCOPY package.json ./"
  )
  expect(problems).toContain("packages/server/src/main.ts is not in the final Docker COPY set")
  expect(imageCopies("FROM build\nCOPY . .\nFROM node\nCOPY --from=build /app/out out\nCOPY a b ./")).toEqual([
    { stage: "build", source: "out", destination: "out" },
    { stage: null, source: "a", destination: "." },
    { stage: null, source: "b", destination: "." }
  ])
  // A root folder the build stage gathers into stands for the gathered paths, at the destination.
  const gather =
    "FROM node AS build\nCOPY . .\nRUN npm run build \\\n  && mkdir /out \\\n  && cp -a --parents package.json packages/server/src \\\n    packages/server/dist /out \\\n  && test -d /out\nFROM node\nCOPY --from=build /out/ ./"
  expect(imageCopies(gather)).toEqual([
    { stage: "build", source: "package.json", destination: "package.json", context: true },
    { stage: "build", source: "packages/server/src", destination: "packages/server/src", context: true },
    { stage: "build", source: "packages/server/dist", destination: "packages/server/dist", context: true }
  ])
  expect(copiedBy("packages/server/src/main.ts", false, imageCopies(gather))).toBe(true)
  expect(copiedBy("packages/server/dist/workers", true, imageCopies(gather))).toBe(true)
  expect(copiedBy("packages/client/src/main.tsx", false, imageCopies(gather))).toBe(false)
  // Without the whole context in the build stage, a gathered path is only a build output.
  expect(copiedBy("packages/server/src/main.ts", false, imageCopies(gather.replace("COPY . .", "")))).toBe(false)
  expect(() => imageCopies("FROM node AS build\nRUN mkdir /out\nFROM node\nCOPY --from=build /out/ ./")).toThrow(
    "nothing is gathered"
  )
  expect(() => imageCopies('FROM node\nCOPY ["a", "b"]')).toThrow("Unsupported COPY")
  // A `*` in a source's last component is the repository's matching files; elsewhere it's refused.
  expect(imageCopies("FROM node\nCOPY spec/*.md spec/").map((copy) => copy.source)).toContain("spec/DESIGN.md")
  expect(imageCopies("FROM node\nCOPY spec/*.md spec/").every((copy) => copy.source.endsWith(".md"))).toBe(true)
  expect(() => imageCopies("FROM node\nCOPY sp*/DESIGN.md spec/")).toThrow("Unsupported COPY")
  expect(() => imageCopies("FROM node\nCOPY spec/?.md spec/")).toThrow("Unsupported COPY")
  expect(() => imageCopies("FROM node\nCOPY spec/*.nothing spec/")).toThrow("COPY matches nothing")
})

it("copies every stamped worker source, tokenizer and licence, and installs external imports", () => {
  const dir = inject("bundleDir")
  const stamp = JSON.parse(readFileSync(join(dir, "stamp.json"), "utf8")) as { sources: Array<string> }
  const rules = dockerIgnore(readFileSync(join(root, ".dockerignore"), "utf8"))
  expect(stamp.sources.length).toBeGreaterThan(100)
  for (const source of stamp.sources) {
    expect(copied(source), source).toBe(true)
    expect(excludedBy(rules, source), source).toBeNull()
  }
  const tokenizerDir = join(server, "src/importer/tokenizers")
  for (const encoding of LOCAL_ENCODINGS) {
    if (!["o200k_base", "cl100k_base", "llama3"].includes(encoding))
      expect(existsSync(join(dir, "tokenizers", `${encoding}.json.gz`)), encoding).toBe(true)
  }
  for (const name of readdirSync(tokenizerDir)) {
    expect(readFileSync(join(dir, "tokenizers", name)).equals(readFileSync(join(tokenizerDir, name))), name).toBe(true)
  }
  const fontDir = join(server, "src/importer/fonts")
  for (const name of readdirSync(fontDir)) {
    expect(readFileSync(join(dir, "fonts", name)).equals(readFileSync(join(fontDir, name))), name).toBe(true)
  }
  for (const [worker] of workers) {
    for (const { fileName: specifier } of ts.preProcessFile(
      readFileSync(join(dir, `${worker}.mjs`), "utf8"),
      true,
      true
    ).importedFiles) {
      if (!isBuiltin(specifier)) expect(productionPackages().has(packageName(specifier)), specifier).toBe(true)
    }
  }
  expect(
    copies.some(
      (copy) => copy.stage === "prod-deps" && copy.source === "node_modules" && copy.destination === "node_modules"
    )
  ).toBe(true)
  expect(copied("packages/server/dist/workers", true)).toBe(true)
  expect(copied("packages/client/dist", true)).toBe(true)
})

it("rejects a COPY to the wrong runtime location and keeps development imports guarded", () => {
  expect(
    copiedBy("packages/server/src/main.ts", false, imageCopies("FROM node\nCOPY packages/server/src elsewhere"))
  ).toBe(false)
  const refs = references(join(server, "src/runMain.ts"))
  for (const specifier of developmentImports) {
    const found = refs.imports.find((entry) => entry.specifier === specifier)!
    expect(found.dynamic).toBe(true)
    expect(found.condition).toBeDefined()
    expect(found.handled).toBe(true)
  }
})
