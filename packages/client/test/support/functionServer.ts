// A small in-memory server for the stored-function calls, with the real one's rules for revisions
// and names (packages/server/src/db/functionWrites.ts). Synthetic data only.
import type {
  BranchFunction,
  BranchFunctionChange,
  FunctionDefinition,
  LibraryFunction,
  LibraryFunctionChange
} from "@dreamspan/shared/functions.ts"
import { FunctionRefused, functionUses } from "@dreamspan/shared/functions.ts"
import { NotFound, ServerError } from "@dreamspan/shared/errors.ts"
import { Effect } from "effect"

interface Revision {
  readonly id: string
  readonly functionId: string
  readonly definition: FunctionDefinition
  readonly origin: "user" | "agent"
  readonly message: string | null
}
interface Local {
  functionId: string
  revisionId: string
  status: "active" | "archived" | "removed"
}
interface Attached {
  alias: string
  agent: string | null
  functionId: string
  revisionId: string
}
interface Entry {
  revisionId: string
  archived: boolean
  deleted: boolean
}

export const define = (name: string, change: Partial<FunctionDefinition> = {}): FunctionDefinition => ({
  name,
  description: `Does ${name}.`,
  parameters: { type: "object", properties: {} },
  body: "return 1",
  ...change
})

/** What a call asks for: each uses its own part. */
interface Ask {
  readonly status: string
  readonly query?: string
  readonly group?: string | null
  readonly offset?: number
  readonly limit?: number
  readonly names?: ReadonlyArray<string>
  readonly name: string
  readonly functionId: string
  readonly revisionId?: string
}

export class FakeServer {
  revisions: Array<Revision> = []
  local = new Map<string, Local>()
  attached: Array<Attached> = []
  library = new Map<string, Entry>()
  /** Every change asked for, in order. */
  changes: Array<BranchFunctionChange | LibraryFunctionChange> = []
  failing = new Set<string>()
  private next = 1

  revise(functionId: string, definition: FunctionDefinition, origin: "user" | "agent" = "user", message?: string) {
    const id = `r${this.next++}`
    this.revisions.push({ id, functionId, definition, origin, message: message ?? null })
    return id
  }
  saveLocal(definition: FunctionDefinition, origin: "user" | "agent" = "user") {
    const functionId = this.local.get(definition.name)?.functionId ?? `local-${definition.name}`
    const revisionId = this.revise(functionId, definition, origin)
    this.local.set(definition.name, { functionId, revisionId, status: "active" })
    return revisionId
  }
  /** A live entry's name is used once. */
  private checkFree(name: string, except?: string) {
    for (const [id, entry] of this.library)
      if (id !== except && !entry.deleted && this.revision(entry.revisionId).definition.name === name)
        this.refuse("exists")
  }
  addLibrary(definition: FunctionDefinition) {
    this.checkFree(definition.name)
    const functionId = `lib-${this.next++}`
    this.library.set(functionId, {
      revisionId: this.revise(functionId, definition),
      archived: false,
      deleted: false
    })
    return functionId
  }
  private revision(id: string) {
    return this.revisions.find((one) => one.id === id)!
  }
  private frozen(name: string, revisionId: string) {
    const { definition, functionId } = this.revision(revisionId)
    return {
      name,
      functionId,
      revisionId,
      description: definition.description,
      group: definition.group ?? null,
      parameters: definition.parameters,
      result: definition.result ?? null,
      uses: functionUses(definition),
      sourceBytes: definition.body.length,
      createdAt: 1
    }
  }
  private branchRows(): Array<BranchFunction> {
    const local = [...this.local].map(([name, one]) => ({
      ...this.frozen(name, one.revisionId),
      source: "local",
      status: one.status,
      agent: null,
      blocked: this.attached.some((other) => other.alias === name) ? "shadowed" : null,
      updateAvailable: false
    }))
    const attached = this.attached.map((one) => ({
      ...this.frozen(one.alias, one.revisionId),
      source: "attached",
      status: "active",
      agent: one.agent,
      blocked: this.library.get(one.functionId)!.deleted ? "deleted" : null,
      updateAvailable: this.library.get(one.functionId)!.revisionId !== one.revisionId
    }))
    const rows = [...local, ...attached]
    const names = new Set(rows.filter((one) => one.status === "active" && one.blocked === null).map((one) => one.name))
    return rows.map((one) => ({
      ...one,
      unresolved: one.uses.functions.filter((name) => !names.has(name)).map((name) => `fn.${name}`)
    })) as unknown as Array<BranchFunction>
  }
  private libraryRow(functionId: string): LibraryFunction {
    const entry = this.library.get(functionId)!
    return {
      ...this.frozen(this.revision(entry.revisionId).definition.name, entry.revisionId),
      archivedAt: entry.archived ? 1 : null,
      deletedAt: entry.deleted ? 1 : null,
      updatedAt: 1
    } as unknown as LibraryFunction
  }
  private view(id: string, current: string) {
    const { definition, functionId, origin, message } = this.revision(id)
    return {
      revision: {
        revisionId: id,
        functionId,
        parentRevisionId: null,
        copiedFromRevisionId: null,
        name: definition.name,
        description: definition.description,
        origin,
        message,
        sourceBytes: 1,
        createdAt: 1,
        current: id === current
      },
      definition
    }
  }
  private history(functionId: string, current: string) {
    const items = this.revisions
      .filter((one) => one.functionId === functionId)
      .reverse()
      .map((one) => this.view(one.id, current).revision)
    return { items, nextOffset: null }
  }
  private page<T extends { name: string; group: string | null }>(rows: Array<T>, ask: Ask) {
    const groups = new Map<string | null, number>()
    for (const { group } of rows) groups.set(group, (groups.get(group) ?? 0) + 1)
    const query = ask.query?.toLowerCase() ?? ""
    const found = rows.filter(
      (one) => one.name.toLowerCase().includes(query) && (ask.group === undefined || one.group === ask.group)
    )
    const offset = ask.offset ?? 0
    const items = found.slice(offset, offset + (ask.limit ?? 50))
    return {
      items,
      total: rows.length,
      groups: [...groups].map(([group, count]) => ({ group, count })),
      nextOffset: offset + items.length < found.length ? offset + items.length : null
    }
  }

  private refuse(reason: FunctionRefused["reason"]): never {
    throw new FunctionRefused({ reason, message: `refused: ${reason}` })
  }
  private expect(expected: unknown, current: string | null) {
    if (expected !== current) this.refuse(expected === null ? "exists" : current === null ? "missing" : "stale")
  }
  private changeBranch(change: BranchFunctionChange) {
    const name =
      change._tag === "Save"
        ? change.definition.name
        : change._tag === "Attach" || change._tag === "Detach"
          ? change.alias
          : change.name
    const here = this.local.get(name)
    const current = here && here.status !== "removed" ? here.revisionId : null
    const pinned = (agent: string | null) => this.attached.find((one) => one.alias === name && one.agent === agent)
    switch (change._tag) {
      case "Save":
        if (this.attached.some((one) => one.alias === name)) this.refuse("name_conflict")
        this.expect(change.expectedRevision, current)
        this.saveLocal(change.definition)
        return { action: "updated", name, revisionId: this.local.get(name)!.revisionId }
      case "Remove":
        this.expect(change.expectedRevision, current)
        here!.status = "removed"
        break
      case "Archive":
        this.expect(change.expectedRevision, current)
        here!.status = change.archived ? "archived" : "active"
        break
      case "Restore":
        this.expect(change.expectedRevision, current)
        if (this.attached.some((one) => one.alias === name)) this.refuse("name_conflict")
        this.local.set(name, { ...here!, revisionId: change.revisionId, status: "active" })
        break
      case "Attach": {
        const { agent, functionId, revisionId } = change
        const pin = pinned(agent)
        this.expect(change.expectedRevision, pin?.revisionId ?? null)
        if (current !== null || this.attached.some((one) => one !== pin && one.alias === name && !(one.agent && agent)))
          this.refuse("name_conflict")
        this.attached = [...this.attached.filter((one) => one !== pin), { alias: name, agent, functionId, revisionId }]
        break
      }
      case "Detach": {
        const pin = pinned(change.agent)
        this.expect(change.expectedRevision, pin?.revisionId ?? null)
        this.attached = this.attached.filter((one) => one !== pin)
      }
    }
    return { action: "updated", name, revisionId: null }
  }
  private changeLibrary(change: LibraryFunctionChange) {
    const entryAt = (id: string, expected?: string) => {
      const entry = this.library.get(id)!
      if (expected !== undefined) this.expect(expected, entry.revisionId)
      return entry
    }
    switch (change._tag) {
      case "Create":
        return this.libraryRow(this.addLibrary(change.definition))
      case "Duplicate":
        return this.libraryRow(this.addLibrary({ ...this.revision(change.revisionId).definition, name: change.name }))
      case "Publish": {
        const definition = { ...this.revision(change.revisionId).definition, name: change.as }
        if (!change.into) return this.libraryRow(this.addLibrary(definition))
        const { functionId, expectedRevision } = change.into
        const into = entryAt(functionId, expectedRevision)
        this.checkFree(definition.name, functionId)
        into.revisionId = this.revise(functionId, definition)
        return this.libraryRow(functionId)
      }
      case "Purge":
        this.library.delete(change.functionId)
        this.attached = this.attached.filter((one) => one.functionId !== change.functionId)
        return null
      case "Revise": {
        const entry = entryAt(change.functionId, change.expectedRevision)
        this.checkFree(change.definition.name, change.functionId)
        entry.revisionId = this.revise(change.functionId, change.definition, "user", change.message)
        break
      }
      case "SetArchived":
        entryAt(change.functionId, change.expectedRevision).archived = change.archived
        break
      case "RestoreRevision":
        this.checkFree(this.revision(change.revisionId).definition.name, change.functionId)
        entryAt(change.functionId, change.expectedRevision).revisionId = change.revisionId
        break
      case "Delete":
        entryAt(change.functionId, change.expectedRevision).deleted = true
        break
      case "Undelete":
        this.checkFree(this.revision(entryAt(change.functionId).revisionId).definition.name, change.functionId)
        entryAt(change.functionId).deleted = false
    }
    return this.libraryRow(change.functionId)
  }

  /** A field, so a test can answer more calls than these. */
  answer = (tag: string, payload: unknown): unknown => {
    const ask = payload as Ask
    switch (tag) {
      case "ListBranchFunctions":
        return this.page(
          this.branchRows().filter(
            (one) => (ask.status === "any" || one.status === ask.status) && (ask.names?.includes(one.name) ?? true)
          ),
          ask
        )
      case "ListLibraryFunctions":
        return this.page(
          [...this.library.keys()]
            .map((id) => this.libraryRow(id))
            .filter(
              (one) =>
                (one.deletedAt !== null ? "deleted" : one.archivedAt !== null ? "archived" : "active") === ask.status
            ),
          ask
        )
      case "GetBranchFunction":
        return this.view(ask.revisionId ?? this.local.get(ask.name)!.revisionId, "")
      case "ListBranchFunctionHistory": {
        const one = this.local.get(ask.name)!
        return this.history(one.functionId, one.revisionId)
      }
      case "GetLibraryFunction": {
        const entry = this.library.get(ask.functionId)
        if (!entry) throw new NotFound({ entity: "function", id: ask.functionId })
        return {
          function: this.libraryRow(ask.functionId),
          source: this.view(ask.revisionId ?? entry.revisionId, entry.revisionId)
        }
      }
      case "CountFunctionAttachments": {
        const branches = this.attached.some((one) => one.functionId === ask.functionId) ? 1 : 0
        return { chats: branches, branches }
      }
      case "ListLibraryFunctionHistory":
        return this.history(ask.functionId, this.library.get(ask.functionId)!.revisionId)
      case "ChangeBranchFunction": {
        const { change } = payload as { change: BranchFunctionChange }
        this.changes.push(change)
        return this.changeBranch(change)
      }
      case "ChangeLibraryFunction": {
        const { change } = payload as { change: LibraryFunctionChange }
        this.changes.push(change)
        return this.changeLibrary(change)
      }
      default:
        throw new Error(`Not a function call: ${tag}`)
    }
  }
  /** Every call, in order. */
  calls: Array<{ readonly tag: string; readonly payload: unknown }> = []
  /** Held before they're answered, by tag. */
  held = new Map<string, Promise<void>>()
  /** Holds the calls of `tag` from here on until the function returned is called. */
  hold(tag: string) {
    let release = () => {}
    this.held.set(tag, new Promise((resolve) => (release = resolve)))
    return () => {
      this.held.delete(tag)
      release()
    }
  }
  readonly call = (tag: string, payload: never) =>
    Effect.suspend(() => {
      this.calls.push({ tag, payload })
      const wait = this.held.get(tag)
      return wait
        ? Effect.flatMap(
            Effect.promise(() => wait),
            () => this.respond(tag, payload)
          )
        : this.respond(tag, payload)
    })
  private respond(tag: string, payload: never) {
    return Effect.suspend(() => {
      if (this.failing.has(tag)) return Effect.fail(new ServerError({ message: "down" } as never))
      try {
        return Effect.succeed(this.answer(tag, payload))
      } catch (error) {
        return Effect.fail(error)
      }
    })
  }
}
