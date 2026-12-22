// Who owns an agent's `scratch` and when it goes (agent/javascript/scratchActors.ts), with real
// scripts: one store for each live run, dropped at its end, and at once when the run may use less,
// between two scripts as during one. Grants here are a map the tests change;
// scratchRevocation.test.ts changes real ones through the app. Synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { watchAccessWrites } from "../src/agent/accessWrites.ts"
import { capabilityDefaults, workshopCapabilities } from "../src/agent/capabilities.ts"
import { type JavaScriptOptions, runJavaScript } from "../src/agent/javascript/runtime.ts"
import { scratchNote, type ScratchReset } from "../src/agent/javascript/scratch.ts"
import { type ScratchActor, type ScratchActorOptions, ScratchActors } from "../src/agent/javascript/scratchActors.ts"
import { AppConfig } from "../src/config.ts"
import { Reader, type Writer } from "../src/db/Database.ts"
import { testConfig } from "./support/config.ts"

const { javaScript } = testConfig({ dataDir: "unused" })

/** What the database would say. `reading` runs inside each read of the grants. */
const world = () => ({
  enabled: true,
  grants: new Map<string, "off" | "ask" | "allow">(),
  shares: [] as Array<{
    id: string
    inode: string
    birthMs: number
    mode: "view" | "edit"
    suspendedAt: number | null
  }>,
  reads: 0,
  reading: Effect.void as Effect.Effect<void, unknown>
})
type World = ReturnType<typeof world>

const layerOf = (state: World) =>
  ScratchActors.layer.pipe(
    Layer.provide([
      Layer.succeed(AppConfig)(testConfig({ dataDir: "unused" })),
      Layer.succeed(Reader)({
        GetPasswordHash: () => Effect.sync(() => (state.enabled ? { user: {}, passwordHash: null } : null)),
        FileSharesGrantedTo: () => Effect.sync(() => state.shares.map((share) => ({ ...share }))),
        WorkshopGrants: () =>
          Effect.suspend(() => {
            state.reads++
            const rows = Array.from(state.grants, ([capability, mode]) => ({ capability, mode }))
            return Effect.as(state.reading, rows)
          })
      } as unknown as Reader["Service"])
    ])
  )

const optionsOf = (
  { userId = "user", rolloutId = "run", scope = null as string | null } = {},
  more: Partial<ScratchActorOptions> = {}
): ScratchActorOptions => ({
  permit: { registries: { workshopCapabilities, capabilityDefaults }, userId, chatId: "chat", rolloutId },
  scope,
  tools: [{ capability: "chats.setup" }, { capability: "commands" }, {}],
  ...more
})
const ownerOf = ({ userId = "user", rolloutId = "run", scope = null as string | null } = {}) => ({
  userId,
  rolloutId,
  scope
})

const run = (actor: ScratchActor, code: string, options: Partial<JavaScriptOptions> = {}) =>
  actor.script(({ store, signal }) =>
    Effect.promise(() =>
      runJavaScript({
        config: javaScript,
        code,
        names: ["wait"],
        call: async () => ({ data: null }),
        ...options,
        signal,
        scratch: store
      })
    )
  )
/** As a host whose step was recorded and shown to the model. */
const step = (actor: ScratchActor, code: string, options: Partial<JavaScriptOptions> = {}) =>
  Effect.gen(function* () {
    const result = yield* run(actor, code, options)
    if (!result.scratch) return { ...result, report: undefined, note: undefined }
    const report = yield* result.error === undefined ? actor.publish(result.scratch) : actor.discard(result.scratch)
    actor.acknowledge(report)
    return { ...result, report, note: scratchNote(report) }
  })
/** `run`, held in a tool call until `go`, and already waiting there. */
const held = (actor: ScratchActor, code: string) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>()
    const go = Promise.withResolvers<void>()
    const fiber = yield* Effect.forkChild(
      step(actor, code, {
        call: async () => {
          Deferred.doneUnsafe(reached, Effect.void)
          await go.promise
          return { data: null }
        }
      })
    )
    yield* Deferred.await(reached)
    return { fiber, go: go.resolve }
  })
const keysOf = (owner = ownerOf()) =>
  Effect.gen(function* () {
    const found = yield* (yield* ScratchActors).inspect(owner)
    return found && found.entries.map(({ key }) => key)
  })

const KEEP = "scratch.set('rows', [1, 2, 3])"

describe("one live run", () => {
  it.live("keeps data between scripts of the run, for that owner alone, until its scope ends", () =>
    Effect.gen(function* () {
      const actors = yield* ScratchActors
      const resets: Array<ScratchReset> = []
      const scope = yield* Scope.make()
      const actor = yield* actors
        .acquire(optionsOf({}, { onReset: (reset) => Effect.sync(() => resets.push(reset)) }))
        .pipe(Scope.provide(scope))
      const others = [{ scope: "gm" }, { rolloutId: "child" }, { userId: "other" }]
      const strangers = yield* Effect.forEach(others, (other) => actors.acquire(optionsOf(other)))
      yield* step(actor, KEEP)
      assert.deepStrictEqual((yield* step(actor, "return scratch.get('rows')")).value, [1, 2, 3])
      for (const stranger of strangers)
        assert.deepStrictEqual((yield* step(stranger, "return scratch.keys()")).value, [])
      for (const other of others) assert.deepStrictEqual(yield* keysOf(ownerOf(other)), [])

      const value = (key?: string) => Effect.map(actors.inspect(ownerOf(), key), (found) => found!.value)
      assert.deepStrictEqual(yield* value("rows"), { key: "rows", text: "[1,2,3]", truncated: false })
      assert.isNull(yield* value("none"))
      assert.isNull(yield* value())
      yield* step(actor, "scratch.set('long', 'x'.repeat(20000))")
      const long = yield* value("long")
      assert.deepStrictEqual([long!.text.length, long!.truncated], [16_384, true])

      assert.isTrue(yield* actors.isLive(ownerOf()))
      assert.isFalse(yield* actors.isLive(ownerOf({ scope: "writer" })))
      yield* Scope.close(scope, Exit.void)
      assert.isFalse(yield* actors.isLive(ownerOf()))
      assert.isNull(yield* actors.inspect(ownerOf(), "rows"))
      assert.deepStrictEqual(resets, [{ reason: "ended", keys: 2 }])
      // A script the host still asks for never starts.
      const late = yield* step(actor, KEEP)
      assert.include(late.error, "stopped")
      assert.isUndefined(late.report)
    }).pipe(Effect.scoped, Effect.provide(layerOf(world())))
  )

  it.live("is one at a time: a second live owner is refused, and the first keeps its data", () =>
    Effect.gen(function* () {
      const actors = yield* ScratchActors
      const first = yield* actors.acquire(optionsOf())
      yield* step(first, KEEP)
      const refused = yield* Effect.flip(Effect.scoped(actors.acquire(optionsOf())))
      assert.strictEqual(refused._tag, "ScratchOwnerLive")
      assert.deepStrictEqual(yield* keysOf(), ["rows"])
      yield* first.end("ended")
      // The next run of the same stage begins empty and says why.
      const next = yield* actors.acquire(optionsOf({}, { after: "resumed" }))
      const { value, note } = yield* step(next, "return scratch.keys()")
      assert.deepStrictEqual(value, [])
      assert.include(note, "the run was resumed")
      assert.isUndefined((yield* step(next, "return 1")).note)
    }).pipe(Effect.scoped, Effect.provide(layerOf(world())))
  )

  it.live("Stop ends the running script and drops everything", () =>
    Effect.gen(function* () {
      const actors = yield* ScratchActors
      const resets: Array<ScratchReset> = []
      let signal: AbortSignal | undefined
      const working = yield* Deferred.make<void>()
      const stage = yield* Effect.forkChild(
        Effect.scoped(
          Effect.gen(function* () {
            const actor = yield* actors.acquire(
              optionsOf({}, { onReset: (reset) => Effect.sync(() => resets.push(reset)) })
            )
            yield* step(actor, KEEP)
            yield* actor.script((script) => {
              signal = script.signal
              return Effect.andThen(Deferred.succeed(working, undefined), Effect.never)
            })
          })
        )
      )
      yield* Deferred.await(working)
      assert.isFalse(signal!.aborted)
      yield* Fiber.interrupt(stage)
      assert.isTrue(signal!.aborted)
      assert.isNull(yield* keysOf())
      assert.deepStrictEqual(resets, [{ reason: "stopped", keys: 1 }])
    }).pipe(Effect.scoped, Effect.provide(layerOf(world())))
  )

  it.live("Resume and an edit can end every stage still live, a script in it included", () =>
    Effect.gen(function* () {
      const actors = yield* ScratchActors
      const gm = yield* actors.acquire(optionsOf({ scope: "gm" }))
      const writer = yield* actors.acquire(optionsOf({ scope: "writer" }))
      const other = yield* actors.acquire(optionsOf({ rolloutId: "other" }))
      for (const actor of [gm, writer, other]) yield* step(actor, KEEP)
      const script = yield* held(gm, "scratch.set('more', 1); await tools.wait({})")
      yield* actors.endRun(ownerOf(), "edited")
      const { error, report, note } = yield* Fiber.join(script.fiber)
      assert.include(error, "stopped")
      assert.strictEqual(report?.outcome, "discarded")
      assert.include(note, "an earlier step was edited")
      assert.isNull(yield* keysOf(ownerOf({ scope: "gm" })))
      assert.isNull(yield* keysOf(ownerOf({ scope: "writer" })))
      assert.deepStrictEqual(yield* keysOf(ownerOf({ rolloutId: "other" })), ["rows"])
      // Another account's run of that id is not theirs to end.
      yield* actors.endRun({ userId: "someone", rolloutId: "other" }, "edited")
      assert.deepStrictEqual(yield* keysOf(ownerOf({ rolloutId: "other" })), ["rows"])
    }).pipe(Effect.scoped, Effect.provide(layerOf(world())))
  )

  it.live("all of a run is emptied and stopped before any journal is waited for, and that only briefly", () =>
    Effect.gen(function* () {
      const actors = yield* ScratchActors
      const told: Array<string> = []
      const signals: Array<AbortSignal> = []
      const stuck = (scope: string) => () =>
        Effect.andThen(
          Effect.sync(() => void told.push(scope)),
          Effect.uninterruptible(Effect.never)
        )
      for (const scope of ["a", "b", "c"]) {
        const actor = yield* actors.acquire(optionsOf({ scope }, { onReset: stuck(scope) }))
        yield* step(actor, KEEP)
        const working = yield* Deferred.make<void>()
        yield* Effect.forkChild(
          actor.script(({ signal }) => {
            signals.push(signal)
            return Effect.andThen(Deferred.succeed(working, undefined), Effect.never)
          })
        )
        yield* Deferred.await(working)
      }
      const ending = yield* Effect.forkChild(actors.endRun(ownerOf(), "edited"))
      while (told.length === 0) yield* Effect.sleep(1)
      assert.deepStrictEqual(
        signals.map(({ aborted }) => aborted),
        [true, true, true]
      )
      for (const scope of ["a", "b", "c"]) assert.isNull(yield* keysOf(ownerOf({ scope })))
      yield* Fiber.join(ending).pipe(Effect.timeout("10 seconds"))
      assert.deepStrictEqual(told, ["a", "b", "c"])
    }).pipe(Effect.scoped, Effect.provide(layerOf(world())))
  )

  it.live("the server goes down although a journal never answers", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const context = yield* Layer.build(layerOf(world())).pipe(Scope.provide(scope))
      yield* Effect.gen(function* () {
        const actors = yield* ScratchActors
        for (const stage of ["a", "b"])
          yield* step(
            yield* actors.acquire(optionsOf({ scope: stage }, { onReset: () => Effect.uninterruptible(Effect.never) })),
            KEEP
          )
        yield* Scope.close(scope, Exit.void).pipe(Effect.timeout("10 seconds"))
        for (const stage of ["a", "b"]) assert.isNull(yield* keysOf(ownerOf({ scope: stage })))
      }).pipe(Effect.provideContext(context))
    }).pipe(Effect.scoped)
  )

  it.live("the server going down ends what still lives", () =>
    Effect.gen(function* () {
      const resets: Array<ScratchReset> = []
      const scope = yield* Scope.make()
      const context = yield* Layer.build(layerOf(world())).pipe(Scope.provide(scope))
      yield* Effect.gen(function* () {
        const actor = yield* (yield* ScratchActors).acquire(
          optionsOf({}, { onReset: (reset) => Effect.sync(() => resets.push(reset)) })
        )
        yield* step(actor, KEEP)
        yield* Scope.close(scope, Exit.void)
        assert.isNull(yield* keysOf())
      }).pipe(Effect.provideContext(context))
      assert.deepStrictEqual(resets, [{ reason: "stopped", keys: 1 }])
    }).pipe(Effect.scoped)
  )
})

describe("less access", () => {
  it.live("between two scripts clears at once and tells the model once", () => {
    const state = world()
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const resets: Array<ScratchReset> = []
      const actor = yield* actors.acquire(optionsOf({}, { onReset: (reset) => Effect.sync(() => resets.push(reset)) }))
      yield* step(actor, KEEP)
      state.grants.set("chats.setup", "off")
      yield* actors.accessChanged("user")
      assert.deepStrictEqual(yield* keysOf(), [])
      assert.deepStrictEqual(resets, [{ reason: "permissions", keys: 1 }])
      const next = yield* step(actor, "return scratch.get('rows') === undefined")
      assert.isTrue(next.value)
      assert.include(next.note, "what this agent may use was reduced. 1 kept key is gone.")
      assert.isUndefined((yield* step(actor, "scratch.set('new', 1)")).note)
      assert.deepStrictEqual(yield* keysOf(), ["new"])
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("during a script with a copy stops it, and drops what it wrote", () => {
    const state = world()
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const actor = yield* actors.acquire(optionsOf())
      yield* step(actor, KEEP)
      const script = yield* held(
        actor,
        "const rows = scratch.get('rows'); scratch.set('copy', rows); await tools.wait({}); return rows"
      )
      state.grants.set("chats.setup", "ask")
      yield* actors.accessChanged()
      const { value, error, report, note } = yield* Fiber.join(script.fiber)
      assert.isUndefined(value)
      assert.include(error, "stopped")
      assert.deepInclude(report, { outcome: "discarded", reset: { reason: "permissions", keys: 1 } })
      assert.include(note, "what this agent may use was reduced")
      assert.deepStrictEqual(yield* keysOf(), [])
      // Already told with the stopped script's own result.
      assert.isUndefined((yield* step(actor, "return 1")).note)
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("leaves a script that began with nothing running, but keeps none of its changes", () => {
    const state = world()
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const actor = yield* actors.acquire(optionsOf())
      const script = yield* held(actor, "await tools.wait({}); scratch.set('late', 1); return 'done'")
      state.grants.set("chats.setup", "off")
      yield* actors.accessChanged("user")
      script.go()
      const { value, report, note } = yield* Fiber.join(script.fiber)
      assert.strictEqual(value, "done")
      assert.deepInclude(report, { outcome: "discarded", discarded: "cleared" })
      assert.include(note, "what this agent may use was reduced")
      assert.deepStrictEqual(yield* keysOf(), [])
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("before a finished script's changes are published drops them", () => {
    const state = world()
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const actor = yield* actors.acquire(optionsOf())
      const { scratch } = yield* run(actor, KEEP)
      assert.strictEqual(scratch!.outcome, "pending")
      state.grants.set("chats.setup", "off")
      yield* actors.accessChanged("user")
      const report = yield* actor.publish(scratch!)
      assert.deepInclude(report, { discarded: "cleared" })
      assert.include(scratchNote(report), "what this agent may use was reduced")
      assert.deepStrictEqual(yield* keysOf(), [])
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("before a script that was let in has begun doesn't hide what it then keeps from later ones", () => {
    const state = world()
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const actor = yield* actors.acquire(optionsOf())
      const less: ReadonlyArray<Effect.Effect<unknown>> = [
        Effect.andThen(
          Effect.sync(() => state.grants.set("chats.setup", "off")),
          actors.accessChanged("user")
        ),
        actor.denied("revoked"),
        Effect.suspend(() => {
          state.grants.set("chats.setup", "off")
          return step(actor, "return 1")
        })
      ]
      for (const lose of less) {
        state.grants.set("chats.setup", "allow")
        const { scratch } = yield* actor.script(({ store, signal }) =>
          Effect.gen(function* () {
            state.grants.set("chats.setup", "ask")
            yield* actors.accessChanged("user")
            return yield* Effect.promise(() =>
              runJavaScript({
                config: javaScript,
                code: KEEP,
                names: [],
                call: async () => ({}),
                signal,
                scratch: store
              })
            )
          })
        )
        assert.strictEqual((yield* actor.publish(scratch!)).outcome, "committed")
        assert.deepStrictEqual(yield* keysOf(), ["rows"])
        yield* lose
        assert.deepStrictEqual(yield* keysOf(), [])
      }
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("of something given while the script ran counts", () => {
    const state = world()
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const actor = yield* actors.acquire(optionsOf())
      const script = yield* held(actor, `await tools.wait({}); ${KEEP}`)
      state.shares = [{ id: "share", inode: "1", birthMs: 1, mode: "view", suspendedAt: null }]
      yield* actors.accessChanged("user")
      script.go()
      yield* Fiber.join(script.fiber)
      assert.deepStrictEqual(yield* keysOf(), ["rows"])
      state.shares = []
      yield* actors.accessChanged("user")
      assert.deepStrictEqual(yield* keysOf(), [])
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("clears at once while an earlier reset is still being recorded, and each is told in order", () => {
    const state = world()
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const resets: Array<ScratchReset> = []
      const answer = yield* Deferred.make<void>()
      const actor = yield* actors.acquire(
        optionsOf(
          {},
          {
            onReset: (reset) =>
              Effect.andThen(
                Effect.sync(() => void resets.push(reset)),
                Deferred.await(answer)
              )
          }
        )
      )
      yield* step(actor, KEEP)
      state.grants.set("chats.setup", "ask")
      const first = yield* Effect.forkChild(actors.accessChanged("user"))
      while (resets.length === 0) yield* Effect.sleep(1)
      const { scratch } = yield* run(actor, KEEP)
      state.grants.set("chats.setup", "off")
      const second = yield* Effect.forkChild(actors.accessChanged("user"))
      // Nobody waits for the first record here, or the gate would be held by it.
      yield* second.pipe(Fiber.join, Effect.timeout("10 seconds"))
      assert.deepInclude(yield* actor.publish(scratch!), { discarded: "cleared" })
      yield* step(actor, KEEP)
      state.grants.set("commands", "off")
      const third = yield* Effect.forkChild(actors.accessChanged("user"))
      yield* Effect.sleep(50)
      assert.deepStrictEqual(yield* keysOf(), [])
      assert.strictEqual(resets.length, 1)
      yield* Deferred.succeed(answer, undefined)
      yield* Fiber.join(third)
      yield* Fiber.join(first)
      assert.deepStrictEqual(
        resets.map(({ reason }) => reason),
        ["permissions", "permissions"]
      )
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("is only that: more, the same, or what the actor can't use changes nothing", () => {
    const state = world()
    state.grants.set("chats.setup", "ask")
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const actor = yield* actors.acquire(optionsOf())
      yield* step(actor, KEEP)
      yield* actors.accessChanged("user")
      state.grants.set("settings", "off")
      state.grants.set("network", "off")
      yield* actors.accessChanged("user")
      state.grants.set("chats.setup", "allow")
      yield* actors.accessChanged("user")
      assert.deepStrictEqual(yield* keysOf(), ["rows"])
      // Another account's change isn't even looked at.
      const { reads } = state
      state.grants.set("chats.setup", "ask")
      yield* actors.accessChanged("other")
      assert.strictEqual(state.reads, reads)
      // Back to what it was at first is still less than it had since.
      yield* actors.accessChanged("user")
      assert.deepStrictEqual(yield* keysOf(), [])
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("that nothing told of is found before the next script, and settings of its tools count", () => {
    const state = world()
    return Effect.gen(function* () {
      const actor = yield* (yield* ScratchActors).acquire(optionsOf())
      yield* step(actor, KEEP)
      state.grants.set("commands.network", "off")
      const { value, note } = yield* step(actor, "return scratch.keys()")
      assert.deepStrictEqual(value, [])
      assert.include(note, "what this agent may use was reduced")
      yield* step(actor, KEEP)
      state.enabled = false
      assert.deepStrictEqual((yield* step(actor, "return scratch.keys()")).value, [])
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("of a shared folder counts for whoever has its files: view for edit, paused, or another folder", () => {
    const state = world()
    const share = { id: "share", inode: "1", birthMs: 1, mode: "edit" as const, suspendedAt: null }
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const actor = yield* actors.acquire(optionsOf())
      const without = yield* actors.acquire(optionsOf({ scope: "chats" }, { tools: [{ capability: "chats.setup" }] }))
      yield* step(without, KEEP)
      for (const less of [
        [{ ...share, mode: "view" as const }],
        [{ ...share, suspendedAt: 1 }],
        [{ ...share, inode: "2" }],
        []
      ]) {
        state.shares = [share]
        yield* actors.accessChanged()
        yield* step(actor, KEEP)
        yield* actors.accessChanged()
        assert.deepStrictEqual(yield* keysOf(), ["rows"])
        state.shares = less
        yield* actors.accessChanged()
        assert.deepStrictEqual(yield* keysOf(), [])
      }
      assert.deepStrictEqual(yield* keysOf(ownerOf({ scope: "chats" })), ["rows"])
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("can't be ruled out when it can't be read, so scratch goes", () => {
    const state = world()
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const actor = yield* actors.acquire(optionsOf())
      yield* step(actor, KEEP)
      state.reading = Effect.fail("storage")
      yield* actors.accessChanged("user")
      assert.deepStrictEqual(yield* keysOf(), [])
      // Data kept while it was unknown doesn't outlive the first answer either.
      yield* step(actor, KEEP)
      state.reading = Effect.void
      yield* actors.accessChanged("user")
      assert.deepStrictEqual(yield* keysOf(), [])
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("is waited for by a look, whose keys, value and reset are of one moment", () => {
    const state = world()
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const actor = yield* actors.acquire(optionsOf())
      yield* step(actor, KEEP)
      const reading = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      state.reading = Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(answer))
      state.grants.set("chats.setup", "off")
      const changed = yield* Effect.forkChild(actors.accessChanged("user"))
      yield* Deferred.await(reading)
      const looking = yield* Effect.forkChild(actors.inspect(ownerOf(), "rows"))
      yield* Effect.yieldNow
      state.reading = Effect.void
      yield* Deferred.succeed(answer, undefined)
      yield* Fiber.join(changed)
      const reset: ScratchReset = { reason: "permissions", keys: 1 }
      assert.deepInclude(yield* Fiber.join(looking), { bytes: 0, entries: [], value: null, reset })
      // The same key set again is another value, with its own size beside it.
      yield* step(actor, "scratch.set('rows', 'after')")
      assert.deepInclude(yield* actors.inspect(ownerOf(), "rows"), {
        entries: [{ key: "rows", bytes: 11 }],
        value: { key: "rows", text: '"after"', truncated: false },
        reset
      })
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("while it is being read for a new script is not lost", () => {
    const state = world()
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const actor = yield* actors.acquire(optionsOf())
      const reading = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      // The first script's own read has the old grants by now, and is slow.
      state.reading = Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(answer))
      const first = yield* Effect.forkChild(step(actor, KEEP))
      yield* Deferred.await(reading)
      state.grants.set("chats.setup", "off")
      const changed = yield* Effect.forkChild(actors.accessChanged("user"))
      yield* Effect.yieldNow
      state.reading = Effect.void
      yield* Deferred.succeed(answer, undefined)
      yield* Fiber.join(changed)
      yield* Fiber.join(first)
      assert.deepStrictEqual(yield* keysOf(), [])
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("a refused call tells of it: revoked always, unavailable when it shows, a declined question never", () => {
    const state = world()
    return Effect.gen(function* () {
      const actor = yield* (yield* ScratchActors).acquire(optionsOf())
      yield* step(actor, KEEP)
      for (const reason of ["declined", "invalid", "unavailable", undefined] as const) yield* actor.denied(reason)
      assert.deepStrictEqual(yield* keysOf(), ["rows"])
      yield* actor.denied("revoked")
      assert.deepStrictEqual(yield* keysOf(), [])
      yield* step(actor, KEEP)
      state.grants.set("chats.setup", "off")
      yield* actor.denied("unavailable")
      assert.deepStrictEqual(yield* keysOf(), [])
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })

  it.live("a reset that can't be recorded still happens", () => {
    const state = world()
    return Effect.gen(function* () {
      const actors = yield* ScratchActors
      const actor = yield* actors.acquire(optionsOf({}, { onReset: () => Effect.die("journal") }))
      yield* step(actor, KEEP)
      state.grants.set("commands", "off")
      yield* actors.accessChanged("user")
      assert.deepStrictEqual(yield* keysOf(), [])
    }).pipe(Effect.scoped, Effect.provide(layerOf(state)))
  })
})

describe("writes that can change access", () => {
  const watched = (result: Effect.Effect<unknown, unknown> = Effect.void, ready: Effect.Effect<void> = Effect.void) =>
    Effect.gen(function* () {
      const told: Array<string | undefined> = []
      const names = [
        ...["SetMcpUse", "AnswerToolApproval", "SettleToolApproval", "AnswerShareInvitation", "SelectVersion"],
        ...["SetMcpShare", "SetUserDisabled", "BinFile", "MoveFileReferences", "RestoreBinItem"],
        ...["SaveDraft", "RunWorkshopOperation"]
      ]
      const writer = watchAccessWrites(
        {
          ...Object.fromEntries(names.map((name) => [name, () => result])),
          Ready: () => ready
        } as unknown as Writer["Service"],
        (userId) => Effect.sync(() => void told.push(userId)),
        yield* Effect.scope
      ) as unknown as Record<string, (payload: unknown) => Effect.Effect<unknown, unknown>>
      return { writer, told }
    })

  it.effect("tell the account, or everyone where others share it, also through an agent's tool", () =>
    Effect.gen(function* () {
      const { writer, told } = yield* watched()
      yield* writer.SaveDraft!({ userId: "a" })
      yield* writer.RunWorkshopOperation!({ userId: "a", operation: "SaveDraft" })
      assert.deepStrictEqual(told, [])
      for (const name of [
        "SetMcpUse",
        "AnswerToolApproval",
        "SettleToolApproval",
        "AnswerShareInvitation",
        "SelectVersion"
      ])
        yield* writer[name]!({ userId: "a" })
      assert.deepStrictEqual(told.splice(0), ["a", "a", "a", "a", "a"])
      for (const name of ["SetMcpShare", "SetUserDisabled", "BinFile", "MoveFileReferences", "RestoreBinItem"])
        yield* writer[name]!({ userId: "a" })
      assert.deepStrictEqual(told.splice(0), [undefined, undefined, undefined, undefined, undefined])
      yield* writer.RunWorkshopOperation!({ userId: "b", operation: "SetMcpUse" })
      assert.deepStrictEqual(told, ["b"])
    }).pipe(Effect.scoped)
  )

  it.live("tell again once the write of a caller that was cut off is over, and don't hold that caller", () =>
    Effect.gen(function* () {
      const over = yield* Deferred.make<void>()
      const { writer, told } = yield* watched(Effect.never, Deferred.await(over))
      const fiber = yield* Effect.forkChild(writer.SetMcpUse!({ userId: "a" }), { startImmediately: true })
      yield* Fiber.interrupt(fiber).pipe(Effect.timeout("10 seconds"))
      while (told.length === 0) yield* Effect.sleep(1)
      yield* Effect.sleep(20)
      assert.deepStrictEqual(told, ["a"])
      yield* Deferred.succeed(over, undefined)
      while (told.length === 1) yield* Effect.sleep(1)
      assert.deepStrictEqual(told, ["a", "a"])
    }).pipe(Effect.scoped)
  )

  it.live("that failed tell too", () =>
    Effect.gen(function* () {
      const { writer, told } = yield* watched(Effect.fail("storage"))
      yield* Effect.exit(writer.BinFile!({ userId: "a" }))
      assert.deepStrictEqual(told, [undefined])
    }).pipe(Effect.scoped)
  )
})
