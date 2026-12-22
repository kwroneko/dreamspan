// The workshop's commands against the real sandbox, with storage stubbed (files4a review fixes):
// - a command changing a folder shared to edit charges and measures the owner's quota, keeps the
//   owner's versions with the acting account, and tells the owner's file managers; over the
//   owner's quota the folder is read-only;
// - taking away what a running command was given stops it at once: Run commands turned off,
//   the account disabled, a share stopped, the sandbox's grant or its consent withdrawn, the
//   admin role gone;
// - background slots are taken before any wait, so calls starting together keep to the limit;
// - the file tools see a shared folder only while it's the folder that was shared;
// - ended background commands are forgotten with their output;
// - a `Shared` in Files that isn't a folder is refused with a plain message;
// - shares of the server plugins' working copies never resolve;
// - Reset and commands exclude each other;
// - a subagent in its own copy reads the workshop's shared folders but writes only in its copy;
// - the app's commands for subagents' copies are running commands: Reset waits for them, and
//   revocation and the app's stop end them;
// - making a subagent's copy (again) goes by Change your files and Run commands as they are when its
//   script starts: Off makes none and ends a script, Ask first asks, once;
// - a command waiting for a free slot is checked again before it starts;
// - turning off Internet from commands stops the commands that have the internet;
// - when storage fails, the recheck counts the account as not an admin and the no-sandbox grant
//   as not given (files6).
// Synthetic data only.
import { mkdir, readFile, rename, symlink, writeFile, stat } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { vi } from "vitest"
import type { CapabilityMode } from "@dreamspan/shared/workshopApi.ts"
import { withWorkshopMediaQuota } from "../src/agent/tools/workshopMediaQuota.ts"
import { makeFileTools } from "../src/agent/tools/files.ts"
import { birthOf } from "../src/files/sharedFolders.ts"
import {
  capabilityDefaults,
  COMMANDS_UNSANDBOXED,
  consentTarget,
  workshopCapabilities
} from "../src/agent/capabilities.ts"
import { QuotaExceeded, type FilesQuota } from "../src/files/quota.ts"
import { makeCommandOutputs } from "../src/files/commandOutput.ts"
import * as environment from "../src/files/environment.ts"
import { linuxBwrap } from "../src/sandbox/linuxBwrap.ts"
import { noSandbox } from "../src/sandbox/none.ts"
import type { RolloutTool, ToolContext, ToolOutput } from "../src/agent/tools.ts"
import type { CommandSandbox, RunResult } from "../src/sandbox/registry.ts"
import { tempDir } from "./support/tempDir.ts"

const commands = (await linuxBwrap.available()).ok
const registries = { workshopCapabilities, capabilityDefaults }
const consent = consentTarget(registries, COMMANDS_UNSANDBOXED)!

interface Share {
  id: string
  grantee: string
  ownerId: string
  ownerHandle: string
  path: string
  inode: number | null
  device: number | null
  birthMs: number | null
  suspendedAt: number | null
  createdAt: number
  mode: "view" | "edit"
}

/**
 * A sandbox whose commands run until they're stopped, so a test can act while one runs; `started`
 * resolves at each start.
 */
const heldSandbox = () => {
  let started: () => void = () => undefined
  const next = () => new Promise<void>((resolve) => (started = resolve))
  let waiting = next()
  let runs = 0
  const sandbox = {
    ...linuxBwrap,
    id: "held",
    available: async () => ({ ok: true as const }),
    run: (_spec: unknown, signal: AbortSignal) =>
      new Promise<RunResult>((resolve) => {
        const end = () =>
          resolve({
            exitCode: null,
            timedOut: false,
            outputCapped: false,
            head: "",
            tail: "",
            outputBytes: 0,
            cwd: null,
            durationMs: 1
          })
        signal.addEventListener("abort", end, { once: true })
        if (signal.aborted) end()
        runs++
        started()
      })
  } as CommandSandbox
  return {
    sandbox,
    /** Resolves once a command started since the last call. */
    started: async () => {
      await waiting
      waiting = next()
    },
    /** How many commands it started. */
    runs: () => runs
  }
}

const world = (
  options: {
    backgroundPerAccount?: number
    perAccount?: number
    allowUnsandboxed?: boolean
    sandbox?: CommandSandbox
  } = {}
) => {
  const dataDir = tempDir("cmdfix")
  const filesDir = join(dataDir, "files")
  const homesDir = join(dataDir, "env-home")
  const state = {
    role: new Map<string, "admin" | "user">([
      ["ben", "user"],
      ["mara", "user"],
      ["ada", "admin"]
    ]),
    disabled: new Set<string>(),
    grants: new Map<string, CapabilityMode>(),
    consented: false,
    shares: [] as Array<Share>,
    overQuota: new Set<string>(),
    /** Storage failing for the account's row, or for the consent's. */
    failAccount: false,
    failConsent: false,
    failVersion: false
  }
  const versions: Array<{ userId: string; actorUserId?: string; paths: Array<string>; rolloutId?: string }> = []
  const changed: Array<{ userId: string; paths: ReadonlyArray<string> }> = []
  const quotaCalls: Array<string> = []
  const user = (id: string) => ({ id, handle: id, displayName: id, role: state.role.get(id) ?? "user" })
  const reader = {
    AuthorizePluginTool: ({ userId }: { userId: string }) =>
      state.disabled.has(userId)
        ? Effect.fail({ _tag: "ApprovalRefused", message: "off" })
        : Effect.succeed(user(userId)),
    WorkshopGrants: ({ target }: { target?: string }) =>
      target === consent && state.failConsent
        ? Effect.fail({ _tag: "StorageError", message: "disk" })
        : Effect.succeed(
            target === consent
              ? state.consented
                ? [{ capability: COMMANDS_UNSANDBOXED, mode: "allow" as const }]
                : []
              : target
                ? []
                : [...state.grants].map(([capability, mode]) => ({ capability, mode }))
          ),
    WorkshopOperationInfo: ({ userId }: { userId: string }) => Effect.succeed({ user: user(userId) }),
    StateEventsAt: () => Effect.succeed([]),
    WorkshopFolderMemory: () => Effect.succeed({ moves: [] }),
    FileSharesGrantedTo: ({ userId }: { userId: string }) =>
      Effect.succeed(
        state.shares
          .filter((s) => s.grantee === userId && !state.disabled.has(s.ownerId))
          .map(({ id, ownerId, ownerHandle, path, inode, device, birthMs, suspendedAt, createdAt, mode }) => ({
            id,
            ownerId,
            ownerHandle,
            path,
            inode,
            device,
            birthMs,
            suspendedAt,
            createdAt,
            mode
          }))
      ),
    GetPasswordHash: ({ userId }: { userId: string }) =>
      state.failAccount
        ? Effect.fail({ _tag: "StorageError", message: "disk" })
        : Effect.succeed(state.disabled.has(userId) ? null : { user: user(userId), passwordHash: null })
  }
  const writer = {
    RecordFileVersions: (input: {
      userId: string
      actorUserId?: string
      versions: ReadonlyArray<{ path: string; rolloutId?: string }>
    }) => {
      if (state.failVersion) return Effect.fail(new Error("synthetic write error"))
      versions.push({
        userId: input.userId,
        ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
        paths: input.versions.map((v) => v.path),
        ...(input.versions[0]?.rolloutId ? { rolloutId: input.versions[0].rolloutId } : {})
      })
      return Effect.succeed(input.versions.map((_, i) => `v${versions.length}-${i}`))
    }
  }
  const checkQuota = (userId: string) => {
    quotaCalls.push(`check ${userId}`)
    return state.overQuota.has(userId) ? Effect.fail(new QuotaExceeded("over")) : Effect.succeed({})
  }
  const quota = {
    check: checkQuota,
    replacement: (userId: string) =>
      checkQuota(userId).pipe(
        Effect.as({
          over: () => "over",
          reserve: () => true,
          keep: (_size, previousBytes, record) =>
            Effect.flatMap(record(previousBytes), (saved) =>
              saved === null ? Effect.fail(new QuotaExceeded("over")) : Effect.succeed(saved)
            ),
          stage: () => undefined,
          committing: () => undefined,
          landed: () => undefined,
          release: () => undefined
        } satisfies Effect.Success<ReturnType<FilesQuota["replacement"]>>)
      ),
    afterCommand: (userId: string) => {
      quotaCalls.push(`after ${userId}`)
      return Effect.succeed(state.overQuota.has(userId) ? "over" : null)
    },
    wrote: () => undefined
  } as unknown as FilesQuota
  const sandboxes = [...(options.sandbox ? [options.sandbox] : []), linuxBwrap, noSandbox]
  const files = makeFileTools({
    dataDir,
    filesDir,
    homesDir,
    reader: reader as never,
    writer: writer as never,
    registries,
    sandboxes: { list: () => sandboxes, get: (id) => sandboxes.find((s) => s.id === id) },
    quota,
    holding: (_hashes, effect) => effect,
    outputs: makeCommandOutputs(dataDir),
    allowUnsandboxed: options.allowUnsandboxed ?? false,
    onChanged: (userId, paths) => changed.push({ userId, paths }),
    limits: {
      defaultTimeoutMs: 60_000,
      maxTimeoutMs: 60_000,
      perAccount: options.perAccount ?? 4,
      perInstance: 16,
      backgroundPerAccount: options.backgroundPerAccount ?? 4,
      backgroundPerInstance: 16,
      backgroundMs: 600_000,
      run: { processes: 256, memoryBytes: 2 ** 30, fileBytes: 2 ** 30, openFiles: 1024, tmpBytes: 2 ** 26 }
    }
  })
  const tool = (id: string) => files.tools.find((t) => t.id === id)! as unknown as RolloutTool<Record<string, unknown>>
  let calls = 0
  const context = (userId: string, workspace?: { start: string; root?: string }) =>
    ({
      userId,
      chatId: `chat-${userId}`,
      forkId: null,
      slotId: "slot",
      versionId: "version",
      rolloutId: `run-${userId}`,
      toolCallId: `call-${++calls}`,
      leafSlotId: null,
      viewers: null,
      reader,
      writer,
      cache: new Map<string, unknown>(),
      ...(workspace ? { workspace } : {})
    }) as unknown as ToolContext
  const run = (
    userId: string,
    id: string,
    args: Record<string, unknown>,
    cache = new Map<string, unknown>(),
    workspace?: { start: string; root?: string }
  ) =>
    tool(id).execute(
      {
        ...(workspace ? { workspace } : {}),
        userId,
        chatId: `chat-${userId}`,
        forkId: null,
        slotId: "slot",
        versionId: "version",
        rolloutId: `run-${userId}`,
        toolCallId: `call-${++calls}`,
        leafSlotId: null,
        viewers: null,
        reader,
        writer,
        cache
      } as unknown as ToolContext,
      args
    ) as Effect.Effect<ToolOutput>
  const root = (userId: string) => join(filesDir, userId)
  /** Mara's folder `notes`, shared with Ben. */
  const share = async (mode: "view" | "edit", path = "notes") => {
    await mkdir(join(root("mara"), path), { recursive: true })
    await writeFile(join(root("mara"), path, "a.txt"), "first\n")
    const entry: Share = {
      id: `share-${state.shares.length + 1}`,
      grantee: "ben",
      ownerId: "mara",
      ownerHandle: "mara",
      path: `/files/${path}`,
      inode: (await stat(join(root("mara"), path))).ino,
      device: (await stat(join(root("mara"), path))).dev,
      birthMs: birthOf(await stat(join(root("mara"), path))),
      suspendedAt: null,
      createdAt: Date.now(),
      mode
    }
    state.shares.push(entry)
    return entry
  }
  const idOf = (text: string) => /cmd_[a-f0-9]{16}/.exec(text)![0]
  const ended = (userId: string, id: string) =>
    Effect.gen(function* () {
      for (let i = 0; i < 100; i++) {
        const out = yield* run(userId, "bash_output", { id })
        if (out.text.includes(": ended")) return out.text
        yield* Effect.sleep("100 millis")
      }
      return "still running"
    })
  return { files, quota, state, versions, changed, quotaCalls, run, tool, context, root, share, idOf, ended, dataDir }
}

it("does not attribute a second workshop's write to a command already running", async () => {
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const sandbox: CommandSandbox = {
    ...heldSandbox().sandbox,
    run: async ({ command }) => {
      if (command === "first") {
        started.resolve()
        await finish.promise
      } else {
        await writeFile(join(w.root("ben"), "made.txt"), "created by the second workshop")
      }
      return {
        exitCode: 0,
        timedOut: false,
        outputCapped: false,
        head: "",
        tail: "",
        outputBytes: 0,
        cwd: null,
        durationMs: 1
      }
    }
  }
  const w = world({ sandbox })
  const first = Effect.runPromise(w.run("ben", "bash", { command: "first" }))
  await Promise.race([started.promise, first])
  const second = Effect.runPromise(w.run("ben", "bash", { command: "second" }))
  try {
    await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 300))])
  } finally {
    finish.resolve()
  }
  assert.notInclude((await first).text, "made.txt")
  assert.include((await second).text, "created /files/made.txt")
  assert.deepStrictEqual(
    w.versions.flatMap((version) => version.paths),
    ["/files/made.txt"]
  )
})

it.each([false, true])("refuses a command revoked during its file scan (background: %s)", async (background) => {
  const held = heldSandbox()
  const w = world({ sandbox: held.sandbox })
  const scanStarted = Promise.withResolvers<void>()
  const finishScan = Promise.withResolvers<void>()
  const scanTree = environment.scanTree
  const scan = vi.spyOn(environment, "scanTree").mockImplementationOnce(async (...args) => {
    scanStarted.resolve()
    await finishScan.promise
    return scanTree(...args)
  })
  const command = Effect.runPromise(w.run("ben", "bash", { command: "true", run_in_background: background }))
  try {
    // Also notice if setup fails before reaching the scan, so this test can't wait forever.
    assert.strictEqual(await Promise.race([scanStarted.promise, command]), undefined)
    w.state.grants.set("commands", "off")
    await Effect.runPromise(w.files.recheckCommands(["ben"]))
    finishScan.resolve()
    const result = await Promise.race([command, held.started().then(() => null)])
    assert.isNotNull(result, "the sandbox must not be invoked")
    assert.include(result!.text, "Not started: Run commands was turned off")
    assert.strictEqual(held.runs(), 0)
  } finally {
    finishScan.resolve()
    scan.mockRestore()
    w.files.stopAll()
    await command
  }
})

it("reports a background failure that arrives while bash_output is waiting", async () => {
  const finish = Promise.withResolvers<void>()
  const w = world({
    sandbox: {
      ...heldSandbox().sandbox,
      run: async (spec) => {
        await finish.promise
        const output = Buffer.from("final output\n")
        spec.onOutput?.(output)
        return {
          exitCode: 7,
          timedOut: false,
          outputCapped: false,
          head: output.toString(),
          tail: "",
          outputBytes: output.length,
          cwd: null,
          durationMs: 1
        }
      }
    }
  })
  const started = await Effect.runPromise(w.run("ben", "bash", { command: "true", run_in_background: true }))
  const setTimeout = globalThis.setTimeout
  const waiting = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
    if (delay === 1000) finish.resolve()
    return setTimeout(callback, delay, ...args)
  })
  try {
    const output = await Effect.runPromise(w.run("ben", "bash_output", { id: w.idOf(started.text) }))
    assert.isTrue(output.isError)
    assert.include(output.text, "exit: 7")
    assert.include(output.text, "final output")
    assert.notInclude(output.text, "still running")
  } finally {
    waiting.mockRestore()
    finish.resolve()
  }
})

it.live.skipIf(!commands)(
  "a command through a folder shared to edit is the owner's: quota, versions with the actor, file managers",
  () =>
    Effect.gen(function* () {
      const w = world()
      yield* Effect.promise(() => w.share("edit"))
      const out = yield* w.run("ben", "bash", {
        command: "echo new > /files/Shared/mara/notes/new.txt; echo more >> /files/Shared/mara/notes/a.txt"
      })
      assert.include(out.text, "exit: 0", out.text)
      assert.include(out.text, "created /files/Shared/mara/notes/new.txt")
      assert.strictEqual(yield* Effect.promise(() => readFile(join(w.root("mara"), "notes/new.txt"), "utf8")), "new\n")
      // Checked before and measured after, like the owner's own commands.
      assert.include(w.quotaCalls, "check mara")
      assert.include(w.quotaCalls, "after mara")
      // The owner's versions, recording Ben, by the owner's paths, not tied to Ben's run.
      const theirs = w.versions.filter((v) => v.userId === "mara")
      assert.sameMembers(
        theirs.flatMap((v) => v.paths),
        ["/files/notes/new.txt", "/files/notes/a.txt"]
      )
      assert.isTrue(theirs.every((v) => v.actorUserId === "ben" && v.rolloutId === undefined))
      // Mara's open file managers are told, by her paths.
      const told = w.changed.filter((c) => c.userId === "mara").flatMap((c) => c.paths)
      assert.include(told, "/files/notes/new.txt")
      assert.notInclude(
        w.changed.filter((c) => c.userId === "ben").flatMap((c) => c.paths),
        "/files/Shared/mara/notes/new.txt"
      )
      // Over Mara's quota, her folder is read-only in Ben's commands.
      w.state.overQuota.add("mara")
      const refused = yield* w.run("ben", "bash", {
        command: "(echo x > /files/Shared/mara/notes/later.txt) 2>/dev/null || echo read-only"
      })
      assert.include(refused.text, "read-only")
      assert.include(refused.text, "over their storage limit")
      assert.isFalse(existsSync(join(w.root("mara"), "notes/later.txt")))
    }),
  120_000
)

it.live.skipIf(!commands)(
  "taking away what a running command was given stops it at once",
  () =>
    Effect.gen(function* () {
      const w = world()
      const background = (userId: string, command = "sleep 300") =>
        w.run(userId, "bash", { command, run_in_background: true }).pipe(Effect.map((out) => w.idOf(out.text)))
      // Run commands turned off.
      const first = yield* background("ben")
      w.state.grants.set("commands", "off")
      assert.strictEqual(yield* w.files.recheckCommands(["ben"]), 1)
      w.state.grants.delete("commands")
      assert.include(yield* w.ended("ben", first), "stopped: Run commands was turned off")
      // The account disabled.
      const second = yield* background("ben")
      w.state.disabled.add("ben")
      assert.strictEqual(yield* w.files.recheckCommands(["ben"]), 1)
      w.state.disabled.delete("ben")
      assert.include(yield* w.ended("ben", second), "stopped: the account was turned off")
      // A share stopped: only the command that had it is stopped.
      const shared = yield* Effect.promise(() => w.share("view"))
      const withShare = yield* background("ben")
      const other = yield* background("mara")
      w.state.shares = w.state.shares.filter((s) => s.id !== shared.id)
      assert.strictEqual(yield* w.files.recheckCommands(), 1)
      assert.include(yield* w.ended("ben", withShare), "no longer shared")
      const still = yield* w.run("mara", "bash_output", { id: other })
      assert.include(still.text, "still running")
      yield* w.run("mara", "bash_stop", { id: other })
    }),
  120_000
)

it.live.skipIf(!commands)(
  "an admin's command without a sandbox stops when the consent or the role goes, and is held together",
  () =>
    Effect.gen(function* () {
      const w = world({ allowUnsandboxed: true })
      w.state.grants.set(COMMANDS_UNSANDBOXED, "allow")
      // A grant without the server's record of the consent doesn't count.
      const plain = yield* w.run("ada", "bash", { command: "echo hi" })
      assert.notInclude(plain.text, "No sandbox")
      w.state.consented = true
      const start = yield* w.run("ada", "bash", { command: "sleep 300", run_in_background: true })
      assert.include(start.text, "Started in the background", start.text)
      const id = w.idOf(start.text)
      w.state.consented = false
      assert.strictEqual(yield* w.files.recheckCommands(["ada"]), 1)
      assert.include(yield* w.ended("ada", id), "stopped: running without a sandbox was turned off")
      w.state.consented = true
      const again = w.idOf((yield* w.run("ada", "bash", { command: "sleep 300", run_in_background: true })).text)
      w.state.role.set("ada", "user")
      assert.strictEqual(yield* w.files.recheckCommands(["ada"]), 1)
      assert.include(yield* w.ended("ada", again), "without a sandbox isn't allowed now")
    }),
  120_000
)

it.live.skipIf(!commands)(
  "background slots are taken before any wait, and ended commands are forgotten with their output",
  () =>
    Effect.gen(function* () {
      const w = world({ backgroundPerAccount: 1 })
      const results = yield* Effect.all(
        [1, 2, 3].map(() => w.run("ben", "bash", { command: "sleep 300", run_in_background: true })),
        { concurrency: "unbounded" }
      )
      const started = results.filter((r) => r.text.includes("Started in the background"))
      assert.strictEqual(started.length, 1, results.map((r) => r.text).join("\n"))
      assert.isTrue(results.filter((r) => r !== started[0]).every((r) => r.text.includes("already running")))
      // A refused start gave its slot back: once the one running stops, another starts.
      yield* w.run("ben", "bash_stop", { id: w.idOf(started[0]!.text) })
      const next = yield* w.run("ben", "bash", { command: "true", run_in_background: true })
      assert.include(next.text, "Started in the background")
      yield* w.ended("ben", w.idOf(next.text))
      assert.strictEqual(w.files.jobCount(), 2)
      yield* w.files.recheckCommands(undefined, Date.now() + 25 * 3600_000)
      assert.strictEqual(w.files.jobCount(), 0)
    }),
  120_000
)

it.live.skipIf(!commands)(
  "shared folders resolve only while they're the folder that was shared",
  () =>
    Effect.gen(function* () {
      const w = world()
      const shared = yield* Effect.promise(() => w.share("view"))
      const read = yield* w.run("ben", "read_file", { path: "/files/Shared/mara/notes/a.txt" })
      assert.include(read.text, "first")
      // Gone to the bin (and maybe back): the share is suspended until Mara shares it again (files4bfix).
      shared.suspendedAt = Date.now()
      const suspended = yield* w.run("ben", "read_file", { path: "/files/Shared/mara/notes/a.txt" })
      assert.isTrue(suspended.isError)
      const suspendedCommand = yield* w.run("ben", "bash", {
        command: "cat /files/Shared/mara/notes/a.txt 2>&1 || true"
      })
      assert.notInclude(suspendedCommand.text.split("Output")[1] ?? "", "first\n")
      // Recorded on another device: not the folder that was shared.
      shared.suspendedAt = null
      const device = shared.device
      shared.device = (device ?? 0) + 1
      assert.isTrue((yield* w.run("ben", "read_file", { path: "/files/Shared/mara/notes/a.txt" })).isError)
      shared.device = device
      assert.include((yield* w.run("ben", "read_file", { path: "/files/Shared/mara/notes/a.txt" })).text, "first")
      // Recorded with another birth time (a recreated folder that got the same inode number): not the folder either.
      const birth = shared.birthMs
      if (birth !== null) {
        shared.birthMs = birth + 1000
        assert.isTrue((yield* w.run("ben", "read_file", { path: "/files/Shared/mara/notes/a.txt" })).isError)
        shared.birthMs = birth
      }
      assert.include((yield* w.run("ben", "read_file", { path: "/files/Shared/mara/notes/a.txt" })).text, "first")
      // Mara moves it and makes another folder of that name: neither the file tools nor commands see it.
      yield* Effect.promise(async () => {
        await rename(join(w.root("mara"), "notes"), join(w.root("mara"), "notes-old"))
        await mkdir(join(w.root("mara"), "notes"))
        await writeFile(join(w.root("mara"), "notes/private.txt"), "private")
      })
      const swapped = yield* w.run("ben", "read_file", { path: "/files/Shared/mara/notes/private.txt" })
      assert.isTrue(swapped.isError)
      assert.notInclude(swapped.text, "private")
      const listed = yield* w.run("ben", "bash", { command: "cat /files/Shared/mara/notes/private.txt 2>&1 || true" })
      assert.notInclude(listed.text.split("Output")[1] ?? "", "private\n")
      // A share without a recorded inode never resolves.
      shared.inode = null
      yield* Effect.promise(() => rename(join(w.root("mara"), "notes"), join(w.root("mara"), "notes-new")))
      yield* Effect.promise(() => rename(join(w.root("mara"), "notes-old"), join(w.root("mara"), "notes")))
      const none = yield* w.run("ben", "read_file", { path: "/files/Shared/mara/notes/a.txt" })
      assert.isTrue(none.isError)
    }),
  120_000
)

it.live.skipIf(!commands)(
  "refuses a Shared that isn't a folder, and never resolves shares of the server plugins' copies",
  () =>
    Effect.gen(function* () {
      const w = world()
      yield* Effect.promise(() => w.share("view"))
      yield* Effect.promise(async () => {
        await mkdir(w.root("ben"), { recursive: true })
        await symlink("/etc", join(w.root("ben"), "Shared"))
      })
      const refused = yield* w.run("ben", "bash", { command: "echo hi" })
      assert.isTrue(refused.isError)
      assert.include(refused.text, "/files/Shared in your files isn't a folder")
      // Plugins/Server and folders around it are never shared.
      const w2 = world()
      w2.state.role.set("mara", "admin")
      yield* Effect.promise(() => w2.share("edit", "Plugins/Server"))
      yield* Effect.promise(() => w2.share("edit", "Plugins"))
      const seen = yield* w2.run("ben", "bash", { command: "ls /files/Shared/mara 2>&1 || echo none-shared" })
      assert.include(seen.text, "none-shared")
      const read = yield* w2.run("ben", "list_files", { path: "/files/Shared/mara/Server" })
      assert.isTrue(read.isError)
    }),
  120_000
)

it.live.skipIf(!commands)(
  "Reset and commands exclude each other",
  () =>
    Effect.gen(function* () {
      const w = world()
      const id = w.idOf((yield* w.run("ben", "bash", { command: "sleep 300", run_in_background: true })).text)
      const busy = yield* w.files.resetHome("ben").pipe(Effect.flip)
      assert.include(String((busy as Error).message), "Commands are running")
      yield* w.run("ben", "bash_stop", { id })
      yield* w.ended("ben", id)
      // A home with many files takes a while to empty: a command started meanwhile is refused,
      // or runs after; its file is never removed under it.
      yield* Effect.promise(async () => {
        const home = join(w.dataDir, "env-home", "ben")
        await mkdir(join(home, "many"), { recursive: true })
        for (let i = 0; i < 3000; i++) await writeFile(join(home, "many", `f${i}`), "x")
      })
      const [, out] = yield* Effect.all(
        [w.files.resetHome("ben").pipe(Effect.exit), w.run("ben", "bash", { command: "echo kept > ~/marker" })],
        { concurrency: "unbounded" }
      )
      const marker = existsSync(join(w.dataDir, "env-home", "ben", "marker"))
      assert.isTrue(out.text.includes("being reset") || marker, out.text)
    }),
  120_000
)

it.live.skipIf(!commands)(
  "a subagent in its own copy reads the workshop's shared folders, and writes only in its copy",
  () =>
    Effect.gen(function* () {
      const w = world()
      yield* Effect.promise(async () => {
        await w.share("view")
        await mkdir(join(w.root("ben"), ".subagents/c1"), { recursive: true })
        await writeFile(join(w.root("ben"), "top.txt"), "mine\n")
      })
      const copy = { start: "/files/.subagents/c1", root: "/files/.subagents/c1" }
      const call = (id: string, args: Record<string, unknown>) =>
        w.run("ben", id, args, new Map(), copy).pipe(
          Effect.map((out) => out.text),
          Effect.catch((error) => Effect.succeed(`refused: ${String((error as Error).message ?? error)}`))
        )
      // The folder shared with the account, as the workshop reads it.
      assert.include(yield* call("read_file", { path: "/files/Shared/mara/notes/a.txt" }), "first")
      // The rest of the account's Files stays outside the copy, for reading and writing.
      assert.include(yield* call("read_file", { path: "/files/top.txt" }), "outside your copy")
      assert.include(yield* call("write_file", { path: "/files/new.txt", content: "x" }), "outside your copy")
      // A shared folder is only read by the file tools, as in the workshop.
      assert.include(
        yield* call("write_file", { path: "/files/Shared/mara/notes/b.txt", content: "x" }),
        "only read it"
      )
      const written = yield* w.run(
        "ben",
        "write_file",
        { path: "/files/.subagents/c1/x.txt", content: "x" },
        new Map(),
        copy
      )
      assert.isNotTrue(written.isError, written.text)
      assert.strictEqual(yield* Effect.promise(() => readFile(join(w.root("ben"), ".subagents/c1/x.txt"), "utf8")), "x")
      // Once the share is stopped, the subagent doesn't see it either.
      w.state.shares = []
      assert.notInclude(yield* call("read_file", { path: "/files/Shared/mara/notes/a.txt" }), "first")
    }),
  120_000
)

it.live("the app's commands for subagents' copies are running commands: Reset, revocation and the app's stop", () =>
  Effect.gen(function* () {
    const held = heldSandbox()
    const w = world({ sandbox: held.sandbox })
    yield* Effect.promise(() => mkdir(join(w.root("ben"), "notes"), { recursive: true }))
    // Making a copy: Reset waits, and Run commands turned off in its workshop stops it.
    const making = Effect.runPromise(Effect.exit(w.files.workspaces.makeCopy(w.context("ben"), "c1", "/files/notes")))
    yield* Effect.promise(() => held.started())
    const busy = yield* w.files.resetHome("ben").pipe(Effect.flip)
    assert.include(String((busy as Error).message), "Commands are running")
    w.state.grants.set("commands", "off")
    assert.strictEqual(yield* w.files.recheckCommands(["ben"]), 1)
    w.state.grants.delete("commands")
    const made = yield* Effect.promise(() => making)
    assert.strictEqual(made._tag, "Failure")
    // Checking a copy after the call (no workshop): the account turned off stops it.
    const record = { path: "/files/.subagents/c2", from: "/files/notes", kind: "files" as const }
    const checking = Effect.runPromise(w.files.workspaces.finishCopy("ben", record))
    yield* Effect.promise(() => held.started())
    w.state.disabled.add("ben")
    assert.strictEqual(yield* w.files.recheckCommands(["ben"]), 1)
    w.state.disabled.delete("ben")
    // A copy that couldn't be checked stays.
    assert.isTrue(yield* Effect.promise(() => checking))
    // The app's stop ends one too, and Reset can run after.
    const again = Effect.runPromise(w.files.workspaces.finishCopy("ben", record))
    yield* Effect.promise(() => held.started())
    w.files.stopAll()
    assert.isTrue(yield* Effect.promise(() => again))
    yield* w.files.resetHome("ben")
  })
)

/**
 * A sandbox for the scripts of one copy, `c1`: the first, the probe, waits for `probed()`, and the
 * second makes the folder. `bash` runs until it's stopped.
 */
const copySandbox = (kind: "files" | "git", place: () => string) => {
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const scripts: Array<"probe" | "make"> = []
  const result = (head: string, exitCode: number | null = 0): RunResult => ({
    exitCode,
    timedOut: false,
    outputCapped: false,
    head,
    tail: "",
    outputBytes: head.length,
    cwd: null,
    durationMs: 1
  })
  const sandbox = {
    ...linuxBwrap,
    id: "copies",
    available: async () => ({ ok: true as const }),
    run: async ({ command }: { command: string }, signal: AbortSignal) => {
      const stopped = new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        signal.addEventListener("abort", () => resolve(), { once: true })
      })
      if (command.includes("holds the slot")) {
        await stopped
        return result("", null)
      }
      scripts.push(scripts.length === 0 ? "probe" : "make")
      if (scripts.length === 1) {
        started.resolve()
        await Promise.race([gate.promise, stopped])
        return signal.aborted ? result("", null) : result(kind === "git" ? "10\n" : "files\n10\n")
      }
      await mkdir(place(), { recursive: true })
      return result("made\n")
    }
  } as unknown as CommandSandbox
  return { sandbox, scripts, probing: started.promise, probed: () => gate.resolve() }
}

for (const kind of ["files", "git"] as const) {
  const copyWorld = (perAccount = 4) =>
    Effect.gen(function* () {
      const place = (): string => join(w.root("ben"), ".subagents/c1")
      const box = copySandbox(kind, place)
      const w = world({ sandbox: box.sandbox, perAccount })
      yield* Effect.promise(() => mkdir(join(w.root("ben"), "notes"), { recursive: true }))
      const denied: Array<string> = []
      const ctx = { ...w.context("ben"), userDenied: (reason: string) => void denied.push(reason) } as ToolContext
      const path = "/files/.subagents/c1"
      const git = { path, from: "/files/notes", kind: "git", top: "/files/notes", branch: "subagent/c1" } as const
      /** A new file copy, or a worktree made again. */
      const make = (approve?: () => Effect.Effect<boolean>) =>
        Effect.runPromise(
          Effect.result(
            kind === "git"
              ? w.files.workspaces.ensureCopy(ctx, git, approve)
              : w.files.workspaces.makeCopy(ctx, "c1", "/files/notes", approve)
          )
        )
      const none = (made: Awaited<ReturnType<typeof make>>, text?: string) => {
        assert.strictEqual(made._tag, "Failure")
        if (text && made._tag === "Failure") assert.include(String((made.failure as Error).message), text)
        assert.isFalse(existsSync(place()), "no copy was made")
      }
      return { ...w, box, denied, make, none }
    })

  for (const capability of ["files", "commands"] as const)
    it.live(`a copy (${kind}) isn't made once ${capability} is turned off during its probe`, () =>
      Effect.gen(function* () {
        const w = yield* copyWorld()
        const making = w.make()
        yield* Effect.promise(() => w.box.probing)
        w.state.grants.set(capability, "off")
        // Run commands stops the probe itself.
        assert.strictEqual(yield* w.files.recheckCommands(["ben"]), capability === "commands" ? 1 : 0)
        w.box.probed()
        w.none(yield* Effect.promise(() => making))
        assert.deepStrictEqual(w.box.scripts, ["probe"])
        assert.deepStrictEqual(w.denied, ["revoked"])
      })
    )

  it.live(`a copy (${kind}) refused as a permission was off already is no withdrawal`, () =>
    Effect.gen(function* () {
      const w = yield* copyWorld()
      w.state.grants.set("commands", "off")
      w.none(yield* Effect.promise(() => w.make()), "one of them is off here")
      assert.deepStrictEqual(w.box.scripts, [])
      assert.deepStrictEqual(w.denied, [])
    })
  )

  it.live(`a copy (${kind}) asks once its permission is turned to Ask first during its probe`, () =>
    Effect.gen(function* () {
      for (const allow of [false, true]) {
        const w = yield* copyWorld()
        let asked = 0
        const making = w.make(() => Effect.sync(() => (asked++, allow)))
        yield* Effect.promise(() => w.box.probing)
        w.state.grants.set("commands", "ask")
        w.box.probed()
        const made = yield* Effect.promise(() => making)
        assert.strictEqual(asked, 1)
        assert.deepStrictEqual(w.denied, [])
        if (!allow) w.none(made, "The user didn't allow making the copy.")
        else assert.strictEqual(made._tag, "Success")
        assert.deepStrictEqual(w.box.scripts, allow ? ["probe", "make"] : ["probe"])
      }
    })
  )

  it.live(`a copy (${kind}) whose question couldn't be shown as its permission went is a withdrawal`, () =>
    Effect.gen(function* () {
      const w = yield* copyWorld()
      w.state.grants.set("files", "ask")
      w.box.probed()
      const made = yield* Effect.promise(() =>
        w.make(() => Effect.sync(() => (w.state.grants.set("files", "off"), false)))
      )
      w.none(made, "The user didn't allow making the copy.")
      assert.deepStrictEqual(w.box.scripts, ["probe"])
      assert.deepStrictEqual(w.denied, ["revoked"])
    })
  )

  it.live(`an allowed copy (${kind}) waiting for its turn isn't made once files is turned off`, () =>
    Effect.gen(function* () {
      const w = yield* copyWorld(1)
      w.state.grants.set("files", "ask")
      w.box.probed()
      const stop = new AbortController()
      let holding: Promise<unknown> | undefined
      const asked = Promise.withResolvers<void>()
      const making = w.make(() =>
        Effect.gen(function* () {
          holding = Effect.runPromiseExit(w.run("ben", "bash", { command: ": holds the slot" }), {
            signal: stop.signal
          })
          // Its command has the only slot by now.
          yield* Effect.sleep("300 millis")
          asked.resolve()
          return true
        })
      )
      yield* Effect.promise(() => asked.promise)
      yield* Effect.sleep("100 millis")
      assert.deepStrictEqual(w.box.scripts, ["probe"])
      w.state.grants.set("files", "off")
      stop.abort()
      yield* Effect.promise(() => holding!)
      w.none(yield* Effect.promise(() => making), "one of them is off here")
      assert.deepStrictEqual(w.box.scripts, ["probe"])
      assert.deepStrictEqual(w.denied, ["revoked"])
    })
  )

  it.live(`a copy (${kind}) turned to Ask first just before its script asks, and then is made`, () =>
    Effect.gen(function* () {
      const w = yield* copyWorld()
      // Allowed when making it began and after the probe, Ask first at the script's turn.
      let reads = 0
      Object.defineProperty(w.state, "grants", {
        get: () => new Map<string, CapabilityMode>([["files", ++reads > 2 ? "ask" : "allow"]])
      })
      w.box.probed()
      let asked = 0
      const made = yield* Effect.promise(() => w.make(() => Effect.sync(() => (asked++, true))))
      assert.strictEqual(made._tag, "Success")
      assert.strictEqual(asked, 1)
      assert.deepStrictEqual(w.box.scripts, ["probe", "make"])
      assert.deepStrictEqual(w.denied, [])
    })
  )
}

it.live("a command waiting for a free slot doesn't start once Run commands was turned off", () =>
  Effect.gen(function* () {
    const held = heldSandbox()
    const w = world({ sandbox: held.sandbox, perAccount: 1 })
    const first = Effect.runPromise(w.run("ben", "bash", { command: "first" }))
    yield* Effect.promise(() => held.started())
    // The second waits for the account's only slot.
    const second = Effect.runPromise(w.run("ben", "bash", { command: "second" }))
    yield* Effect.sleep("300 millis")
    assert.strictEqual(held.runs(), 1)
    w.state.grants.set("commands", "off")
    assert.strictEqual(yield* w.files.recheckCommands(["ben"]), 1)
    assert.include((yield* Effect.promise(() => first)).text, "stopped: Run commands was turned off")
    yield* Effect.sleep("300 millis")
    const started = held.runs()
    // Had it started, the next check stops it, so the test ends either way.
    yield* w.files.recheckCommands(["ben"])
    const out = yield* Effect.promise(() => second)
    assert.strictEqual(started, 1, out.text)
    assert.isTrue(out.isError)
    assert.include(out.text, "Not started: Run commands was turned off")
  })
)

it.live("turning off Internet from commands stops those that have it, not those without", () =>
  Effect.gen(function* () {
    const held = heldSandbox()
    const w = world({ sandbox: held.sandbox })
    const online = w.idOf((yield* w.run("ben", "bash", { command: "online", run_in_background: true })).text)
    yield* Effect.promise(() => held.started())
    w.state.grants.set("commands.network", "off")
    assert.strictEqual(yield* w.files.recheckCommands(["ben"]), 1)
    assert.include(yield* w.ended("ben", online), "stopped: Internet from commands was turned off")
    // One started without the internet keeps running.
    const offline = w.idOf((yield* w.run("ben", "bash", { command: "offline", run_in_background: true })).text)
    yield* Effect.promise(() => held.started())
    assert.strictEqual(yield* w.files.recheckCommands(["ben"]), 0)
    yield* w.run("ben", "bash_stop", { id: offline })
  })
)

it.live.skipIf(!commands)(
  "when storage fails, a command without a sandbox is stopped (not an admin, no grant)",
  () =>
    Effect.gen(function* () {
      const w = world({ allowUnsandboxed: true })
      w.state.grants.set(COMMANDS_UNSANDBOXED, "allow")
      w.state.consented = true
      const start = () =>
        w.run("ada", "bash", { command: "sleep 300", run_in_background: true }).pipe(
          Effect.map((out) => {
            assert.include(out.text, "Started in the background", out.text)
            return w.idOf(out.text)
          })
        )
      // The account can't be read: counted as not an admin.
      const first = yield* start()
      w.state.failAccount = true
      assert.strictEqual(yield* w.files.recheckCommands(["ada"]), 1)
      w.state.failAccount = false
      assert.include(yield* w.ended("ada", first), "stopped: running commands without a sandbox isn't allowed now")
      // The consent can't be read: the grant counts as not given.
      const second = yield* start()
      w.state.failConsent = true
      assert.strictEqual(yield* w.files.recheckCommands(["ada"]), 1)
      w.state.failConsent = false
      assert.include(yield* w.ended("ada", second), "stopped: running without a sandbox was turned off")
    }),
  120_000
)

it.live.skipIf(!commands || !linuxBwrap.inputModes?.includes("tty"))(
  "a sandbox terminal keeps its private TTY, owner, branch and input limits",
  () =>
    Effect.gen(function* () {
      const w = world()
      w.state.grants.set("commands.network", "off")
      const started = yield* w.run("ben", "bash", {
        command:
          '[[ -t 0 && -t 1 && -z "$HTTPS_PROXY" ]] || exit 3; stty size; echo waiting; read -r line; printf "got %s" "$line" | tee answer.txt',
        tty: true
      })
      const id = w.idOf(started.text)
      const input = { id, text: "hello $(false)\n" }
      for (const name of ["bash_input", "bash_stop", "bash_output"])
        assert.isTrue((yield* w.run("mara", name, input)).isError)
      for (const change of [{ chatId: "another" }, { rolloutId: "another" }, { forkId: "another" }]) {
        const wrong = yield* w.tool("bash_input").execute({ ...w.context("ben"), ...change } as ToolContext, input)
        assert.isTrue(wrong.isError)
      }
      assert.isTrue((yield* w.run("ben", "bash_input", { id, text: "語".repeat(8192) })).isError)
      assert.isTrue((yield* w.run("ben", "bash", { command: "true" })).isError)
      assert.isTrue((yield* w.run("ben", "write_file", { path: "other", content: "x" })).isError)
      const prompt = yield* w.run("ben", "bash_output", { id })
      assert.include(prompt.text, "waiting")
      assert.include(prompt.text, "24 80")
      const send = (text: string, eof = false) => w.run("ben", "bash_input", { id, text, eof })
      assert.include((yield* send("語".repeat(1366))).text, "4095")
      assert.include((yield* send("wrong", true)).text, "Nothing sent")
      assert.include((yield* send("prefix ")).text, "Queued")
      assert.include((yield* send("x".repeat(4090))).text, "4095")
      assert.include((yield* send("", true)).text, "Nothing sent")
      w.state.overQuota.add("ben")
      assert.isTrue((yield* w.run("ben", "bash_input", input)).isError)
      w.state.overQuota.delete("ben")
      const sent = yield* w.run("ben", "bash_input", input)
      assert.include(sent.text, "Queued")
      const output = yield* w.ended("ben", id)
      assert.include(output, "exit: 0")
      assert.include(output, "created /files/answer.txt")
      assert.strictEqual(
        yield* Effect.promise(() => readFile(join(w.root("ben"), "answer.txt"), "utf8")),
        "got prefix hello $(false)"
      )
      assert.isTrue((yield* w.run("ben", "bash_input", input)).isError)
      assert.isTrue(w.versions.some((v) => v.rolloutId === "run-ben" && v.paths.includes("/files/answer.txt")))
    }),
  30000
)

it.live.skipIf(!commands)(
  "interactive jobs obey timeout, EOF, stop and live network revocation",
  () =>
    Effect.gen(function* () {
      const w = world()
      const start = (command: string, timeout_ms = 30000) =>
        w.run("ben", "bash", { command, interactive: true, timeout_ms }).pipe(Effect.map((out) => w.idOf(out.text)))
      const timeout = yield* start("read -r x", 1000)
      assert.include(yield* w.ended("ben", timeout), "timeout")
      const eof = yield* start("cat; echo done")
      yield* w.run("ben", "bash_input", { id: eof, text: "one" })
      yield* w.run("ben", "bash_input", { id: eof, text: "two", eof: true })
      assert.include(yield* w.ended("ben", eof), "onetwodone")
      const stopped = yield* start("sleep 300")
      yield* w.run("ben", "bash_stop", { id: stopped })
      assert.include(yield* w.ended("ben", stopped), "stopped with bash_stop")
      w.state.grants.set("commands.network", "allow")
      const revoked = yield* start("read -r x; echo bad > bad.txt")
      w.state.grants.set("commands.network", "off")
      const refused = yield* w.run("ben", "bash_input", { id: revoked, text: "go\n" })
      assert.isTrue(refused.isError)
      assert.include(yield* w.ended("ben", revoked), "Internet from commands was turned off")
      assert.isFalse(existsSync(join(w.root("ben"), "bad.txt")))
      yield* w.files.resetHome("ben")
    }),
  30000
)

it("never falls back from an unsupported terminal to an ordinary command", async () => {
  const held = heldSandbox()
  const w = world({ sandbox: { ...held.sandbox, inputModes: ["pipe"] } })
  const refused = await Effect.runPromise(w.run("ben", "bash", { command: "true", tty: true }))
  assert.isTrue(refused.isError)
  assert.strictEqual(held.runs(), 0)
})

it.each([true, false])(
  "refuses competing writes across writable trees until release (interactive: %s)",
  async (interactive) => {
    const held = heldSandbox()
    const w = world({ sandbox: { ...held.sandbox, inputModes: ["pipe"] } })
    w.state.grants.set("files", "allow")
    await w.share("edit")
    const run = (user: string, name: string, args: Record<string, unknown>) =>
      Effect.runPromise(w.run(user, name, args))
    const id = w.idOf((await run("ben", "bash", { command: "wait", run_in_background: true, interactive })).text)
    try {
      for (const user of ["ben", "mara"]) {
        for (const result of [
          await run(user, "bash", { command: "true" }),
          await run(user, "write_file", { path: "busy", content: "x" })
        ]) {
          assert.isTrue(result.isError)
          assert.include(result.text, "timeout is at")
          if (user === "ben") assert.include(result.text, id)
          else {
            assert.notInclude(result.text, id)
            assert.notInclude(result.text, "bash_stop")
          }
        }
        const ctx = w.context(user)
        const error = await Effect.runPromise(
          Effect.flip(
            withWorkshopMediaQuota(ctx, w.quota, [{ sha256: "hash", byteSize: 1 }], "save", () =>
              Effect.die("unexpected save")
            )
          )
        )
        assert.include((error as Error).message, "timeout is at")
        assert.isNull(
          await Effect.runPromise(
            w.files.saveGeneratedImage(ctx, { bytes: Buffer.from("x"), mime: "image/png", mediaId: "synthetic" })
          )
        )
      }
      for (const [change, where] of [
        [{ rolloutId: "other" }, "another reply"],
        [{ chatId: "elsewhere" }, "another workshop"]
      ] as const) {
        const result = await Effect.runPromise(
          w.tool("bash").execute({ ...w.context("ben"), ...change } as ToolContext, { command: "true" })
        )
        assert.include(result.text, where)
        if (interactive) assert.notInclude(result.text, "bash_input")
      }
      assert.strictEqual(held.runs(), 1)
    } finally {
      await run("ben", "bash_stop", { id })
    }
    assert.isNotTrue((await run("mara", "write_file", { path: "free", content: "x" })).isError)
    assert.isNotNull(
      await Effect.runPromise(
        w.files.saveGeneratedImage(w.context("ben"), {
          bytes: Buffer.from("x"),
          mime: "image/png",
          mediaId: "synthetic"
        })
      )
    )
  }
)

it.each([true, false])(
  "retains exit and output when the final scan or version save fails (background: %s)",
  async (background) => {
    const w = world({
      sandbox: {
        ...heldSandbox().sandbox,
        run: async (spec) => {
          const output = Buffer.from("\x1b[31mran once\x1b[0m\x07")
          spec.onOutput?.(output)
          await writeFile(join(spec.mounts[0]!.source, spec.command), "yes")
          return {
            exitCode: 0,
            timedOut: false,
            outputCapped: false,
            head: output.toString(),
            tail: "",
            outputBytes: output.length,
            cwd: null,
            durationMs: 1
          }
        }
      }
    })
    for (const version of [false, true]) {
      const first = environment.scanTree
      const scan = vi.spyOn(environment, "scanTree")
      if (!version) {
        scan.mockImplementationOnce(first).mockRejectedValueOnce(new Error("synthetic scan error"))
      }
      w.state.failVersion = version
      try {
        const start = await Effect.runPromise(
          w.run("ben", "bash", { command: version ? "version" : "scan", run_in_background: background })
        )
        const result = background ? await Effect.runPromise(w.ended("ben", w.idOf(start.text))) : start.text
        assert.include(result, "exit: 0")
        assert.include(result, "ran once")
        const [row] = w.files.inspectCommands("ben", [
          { kind: "shell.run", rolloutId: "run-ben", toolCallId: "call-1" } as never
        ])
        assert.strictEqual(row?.commandReview?.output, "ran once")
        assert.include(result, version ? "versions could not be saved" : "File scan")
        assert.notInclude(result, "couldn't run")
        assert.include(w.quotaCalls, "after ben")
      } finally {
        scan.mockRestore()
      }
    }
  }
)
it("preserves revocation and stop reasons if the final scan fails", async () => {
  for (const revoke of [true, false]) {
    const w = world({ sandbox: heldSandbox().sandbox })
    const start = await Effect.runPromise(w.run("ben", "bash", { command: "wait", run_in_background: true }))
    const id = w.idOf(start.text)
    const scan = vi.spyOn(environment, "scanTree").mockRejectedValueOnce(new Error("scan"))
    try {
      if (revoke) {
        w.state.grants.set("commands.network", "off")
        await Effect.runPromise(w.files.recheckCommands())
      } else await Effect.runPromise(w.run("ben", "bash_stop", { id }))
      const result = await Effect.runPromise(w.ended("ben", id))
      assert.include(result, revoke ? "Internet from commands was turned off" : "stopped with bash_stop")
      assert.include(result, "File scan")
    } finally {
      scan.mockRestore()
    }
  }
})

it.live.skipIf(!commands)("read-only watchers see edits but cannot write or claim another command's versions", () =>
  Effect.gen(function* () {
    const w = world()
    w.state.grants.set("commands.network", "off")
    yield* Effect.promise(() => w.share("edit"))
    const start = yield* w.run("ben", "bash", {
      command:
        "if touch /files/nope || touch ~/nope || test -e /files/Shared/mara/notes; then exit 7; fi; while ! test -f /files/signal; do sleep .05; done; cat /files/signal",
      run_in_background: true,
      read_only: true,
      timeout_ms: 15000
    })
    const id = w.idOf(start.text)
    const result = yield* w.run("ben", "bash", { command: "echo observed > signal" })
    assert.include(result.text, "exit: 0")
    const end = yield* w.ended("ben", id)
    assert.include(end, "exit: 0")
    assert.include(end, "observed")
    assert.notInclude(end, "created /files/signal")
    assert.deepStrictEqual(
      w.versions.flatMap((v) => v.paths),
      ["/files/signal"]
    )
  })
)
