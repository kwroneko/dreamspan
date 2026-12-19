// Editing library documents (ARCHITECTURE.md "Editing the library"; DESIGN §4, §6.2). Each
// field the user edits is a draft keyed by its path in the document, so every field keeps
// its own undo history on the server. The working document is the ref's head with every
// draft applied; the client builds it to show the diff, and the writer builds it again,
// from the drafts it holds, to commit a revision. Both use the functions here.
import type { ChatId, EntityId } from "./chat.ts"
import { Result, Schema, SchemaIssue } from "effect"
import { CARD_SCHEMA_VERSION, CardDoc } from "./docs/card.ts"
import { LorebookDoc } from "./docs/lorebook.ts"
import { NOTE_SCHEMA_VERSION, NoteDoc, upgradedCondition } from "./docs/note.ts"
import { withMain } from "./presetOrder.ts"
import { PresetDoc } from "./docs/preset.ts"
import { newWorkflowDoc, validateWorkflowDoc, WorkflowDoc } from "./docs/workflow.ts"
import type { Doc, EntityKind } from "./library.ts"

export { newWorkflowDoc }

export type FieldPath = ReadonlyArray<string | number>

/**
 * A draft's field: a text at a path, or any JSON value at a path (a number, a switch, a list,
 * a new prompt). Paths name array elements by identity where they have one (`identifier=main`,
 * as merge conflicts do), so reordering doesn't move a draft to another element.
 */
export interface EditField {
  readonly kind: "text" | "value"
  readonly path: FieldPath
}

export const textField = (path: FieldPath) => JSON.stringify(path)
export const valueField = (path: FieldPath) => `=${JSON.stringify(path)}`

/**
 * A preset's structural changes held behind its unsaved bar (owner, 2026-11-01 and 2026-11-02):
 * prompts moved, deleted or added and lorebooks attached or taken off, as JSON (`HeldChanges` in
 * presetHeld.ts). It's an editor field like the others, with a draft and its history, but not a
 * field of the document: applying drafts, a save and a generation's checkpoint leave it out
 * (the checkpoint leaves an added prompt's definition out too), and only the bar's Save applies it.
 */
export const HELD_FIELD = textField(["~held"])
export const isHeldField = (field: string) => field === HELD_FIELD

/** Keys that could reach a prototype if a later assignment met them. */
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"])
const IDENTITY = /^(id|identifier|uid)=(.+)$/s
const MAX_PATH = 8
const MAX_SEGMENT = 300

/** A field as the client named it, or null if it isn't one (only the canonical spelling counts). */
export const parseField = (field: string): EditField | null => {
  const kind = field.startsWith("=") ? "value" : "text"
  let path: unknown
  try {
    path = JSON.parse(kind === "value" ? field.slice(1) : field)
  } catch {
    return null
  }
  if (!Array.isArray(path) || path.length === 0 || path.length > MAX_PATH) return null
  const valid = path.every((segment: unknown) =>
    typeof segment === "number"
      ? Number.isSafeInteger(segment) && segment >= 0
      : typeof segment === "string" && segment.length > 0 && segment.length <= MAX_SEGMENT && !FORBIDDEN.has(segment)
  )
  if (!valid) return null
  const parsed = { kind, path: path as FieldPath } as const
  return (kind === "value" ? valueField(parsed.path) : textField(parsed.path)) === field ? parsed : null
}

const isObject = (u: unknown): u is Record<string, unknown> => typeof u === "object" && u !== null && !Array.isArray(u)

const identityOf = (segment: string) => {
  const match = IDENTITY.exec(segment)
  return match ? { key: match[1]!, value: match[2]! } : null
}

const matches = (element: unknown, id: { key: string; value: string }) =>
  isObject(element) && Object.hasOwn(element, id.key) && String(element[id.key]) === id.value

const IDENTITY_KEYS = ["id", "identifier", "uid"] as const

interface IdentityIndex {
  readonly length: number
  readonly map: Map<string, number>
}

const identityIndexCache = new WeakMap<readonly unknown[], IdentityIndex>()

const buildIdentityIndex = (arr: readonly unknown[]): IdentityIndex => {
  const map = new Map<string, number>()
  for (let i = 0; i < arr.length; i++) {
    const element = arr[i]
    if (!isObject(element)) continue
    for (const key of IDENTITY_KEYS) {
      if (Object.hasOwn(element, key)) {
        const segment = `${key}=${String(element[key])}`
        if (!map.has(segment)) map.set(segment, i)
      }
    }
  }
  const entry: IdentityIndex = { length: arr.length, map }
  identityIndexCache.set(arr, entry)
  return entry
}

const findIndexByIdentity = (arr: readonly unknown[], segment: string, id: { key: string; value: string }): number => {
  if (arr.length === 0) return -1
  if (arr.length <= 8) {
    for (let i = 0; i < arr.length; i++) {
      if (matches(arr[i], id)) return i
    }
    return -1
  }
  let entry = identityIndexCache.get(arr)
  const fresh = entry === undefined || entry.length !== arr.length
  if (fresh) {
    entry = buildIdentityIndex(arr)
  }
  const idx = entry!.map.get(segment)
  if (idx !== undefined) {
    if (matches(arr[idx], id)) return idx
    // Cache entry went stale due to in-place mutation; rebuild once.
    entry = buildIdentityIndex(arr)
    return entry.map.get(segment) ?? -1
  }
  if (!fresh) {
    // Guard against in-place replacement at the same length turning a prior miss stale.
    for (let i = 0; i < arr.length; i++) {
      if (matches(arr[i], id)) {
        buildIdentityIndex(arr)
        return i
      }
    }
  }
  return -1
}

const step = (container: unknown, segment: string | number): unknown => {
  if (Array.isArray(container)) {
    if (typeof segment === "number") return container[segment]
    const id = identityOf(segment)
    if (!id) return undefined
    const index = findIndexByIdentity(container, segment, id)
    return index >= 0 ? container[index] : undefined
  }
  if (isObject(container) && typeof segment === "string") {
    return Object.hasOwn(container, segment) ? container[segment] : undefined
  }
  return undefined
}

/** The value at `path`, or undefined where there's none. Own keys only. */
export const getAt = (doc: unknown, path: FieldPath): unknown => path.reduce(step, doc)

/** Whether a JSON value has a key that could reach a prototype, at any depth. */
const hasForbiddenKey = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(hasForbiddenKey)
    : isObject(value) && Object.keys(value).some((key) => FORBIDDEN.has(key) || hasForbiddenKey(value[key]))

/** Why a value can't go at a path. `orphan`: what it was in is gone (deleted, or never there). */
interface Refusal {
  readonly reason: string
  readonly orphan: boolean
}

const shallowCopyObject = (obj: Record<string, unknown>): Record<string, unknown> => {
  const proto = Object.getPrototypeOf(obj)
  if (proto !== Object.prototype && proto !== null) {
    return Object.create(proto, Object.getOwnPropertyDescriptors(obj)) as Record<string, unknown>
  }
  const out: Record<string, unknown> = proto === null ? (Object.create(null) as Record<string, unknown>) : {}
  for (const key of Object.keys(obj)) {
    if (key === "__proto__") {
      Object.defineProperty(out, key, { value: obj[key], enumerable: true, configurable: true, writable: true })
    } else {
      out[key] = obj[key]
    }
  }
  return out
}

const cloneContainer = (node: Record<string, unknown> | unknown[]): Record<string, unknown> | unknown[] =>
  Array.isArray(node) ? node.slice() : shallowCopyObject(node)

const IDENTITY_KEY_SET = new Set<string>(IDENTITY_KEYS)

/**
 * Copy-on-write put of `value` at `path` in `root`, cloning only the containers along the path
 * not already in `owned`. Undefined removes what's there; in a list, so does null, and an
 * identity no element has adds one at the end. Returns the (possibly new) root and any refusal.
 */
const setAtCow = (
  root: Doc,
  path: FieldPath,
  value: unknown,
  owned: WeakSet<object>
): { readonly doc: Doc; readonly refusal: Refusal | null } => {
  type Link = { readonly container: Record<string, unknown> | unknown[]; readonly key: string | number }
  const chain: Array<Link> = []
  let current: unknown = root
  for (let i = 0; i < path.length - 1; i++) {
    const segment = path[i]!
    if (Array.isArray(current)) {
      let idx: number
      if (typeof segment === "number") idx = segment
      else {
        const id = identityOf(segment)
        idx = id ? findIndexByIdentity(current, segment, id) : -1
      }
      if (idx < 0 || idx >= current.length) {
        current = undefined
        break
      }
      chain.push({ container: current, key: idx })
      current = current[idx]
    } else if (isObject(current) && typeof segment === "string" && Object.hasOwn(current, segment)) {
      chain.push({ container: current, key: segment })
      current = current[segment]
    } else {
      current = undefined
      break
    }
  }

  const parent = current
  const last = path.at(-1)!
  const remove = value === undefined || (value === null && Array.isArray(parent))

  // Validate before cloning anything along the path.
  let arrayAction:
    | { readonly kind: "number"; readonly index: number; readonly remove: boolean }
    | { readonly kind: "identity"; readonly index: number; readonly remove: boolean }
    | null = null
  if (Array.isArray(parent)) {
    if (typeof last === "number") {
      if (last > parent.length || (last === parent.length && remove)) {
        return { doc: root, refusal: { reason: "there's no such element", orphan: false } }
      }
      arrayAction = { kind: "number", index: last, remove }
    } else {
      const id = identityOf(last)
      if (id === null) {
        return { doc: root, refusal: { reason: "a list's elements are named by their id", orphan: false } }
      }
      const index = findIndexByIdentity(parent, last, id)
      if (!remove && !matches(value, id)) {
        return { doc: root, refusal: { reason: "the element doesn't have the id its path names", orphan: false } }
      }
      arrayAction = { kind: "identity", index, remove }
    }
  } else if (!(isObject(parent) && typeof last === "string")) {
    return { doc: root, refusal: { reason: "the document has no place for it", orphan: parent === undefined } }
  }

  // Clone unowned containers along the chain from root down to `parent`.
  let nextRoot: Doc = root
  let parentContainer: Record<string, unknown> | unknown[] | null = null
  let prevKey: string | number | null = null
  const attach = (cloned: Record<string, unknown> | unknown[]) => {
    if (parentContainer === null) {
      nextRoot = cloned as Doc
    } else if (Array.isArray(parentContainer)) {
      parentContainer[prevKey as number] = cloned
    } else if (prevKey === "__proto__") {
      Object.defineProperty(parentContainer, "__proto__", {
        value: cloned,
        enumerable: true,
        configurable: true,
        writable: true
      })
    } else {
      parentContainer[prevKey as string] = cloned
    }
  }

  for (const link of chain) {
    let node = link.container
    if (!owned.has(node)) {
      node = cloneContainer(node)
      owned.add(node)
      attach(node)
    }
    parentContainer = node
    prevKey = link.key
  }

  let target = parent as Record<string, unknown> | unknown[]
  if (!owned.has(target)) {
    target = cloneContainer(target)
    owned.add(target)
    attach(target)
  }

  if (arrayAction !== null) {
    const arr = target as unknown[]
    identityIndexCache.delete(arr)
    if (arrayAction.kind === "number") {
      if (arrayAction.remove) arr.splice(arrayAction.index, 1)
      else arr[arrayAction.index] = value
    } else {
      if (arrayAction.remove) {
        if (arrayAction.index >= 0) arr.splice(arrayAction.index, 1)
      } else if (arrayAction.index >= 0) {
        arr[arrayAction.index] = value
      } else {
        arr.push(value)
      }
    }
    return { doc: nextRoot, refusal: null }
  }

  const obj = target as Record<string, unknown>
  const key = last as string
  if (remove) delete obj[key]
  else obj[key] = value
  if (IDENTITY_KEY_SET.has(key) && Array.isArray(parentContainer)) {
    identityIndexCache.delete(parentContainer)
  }
  return { doc: nextRoot, refusal: null }
}

/** Lists whose elements have ids, by kind: a path names their elements by id, never by index. */
const IDENTIFIED: Partial<Record<EntityKind, ReadonlyArray<string>>> = {
  card: ["modules", "character_book/entries", "regex"],
  preset: ["prompts", "order", "regex", "lorebooks"],
  workflow: ["stages", "slots/models", "slots/presets", "slots/tools"]
}

/** Whether a path goes into a list with ids by an index, where a reorder would move it to another element. */
const indexIntoIdentified = (kind: EntityKind, doc: unknown, path: FieldPath) =>
  path.some((segment, at) => {
    if (typeof segment !== "number") return false
    const list = getAt(doc, path.slice(0, at))
    const known = IDENTIFIED[kind]?.includes(path.slice(0, at).join("/")) ?? false
    const identified =
      Array.isArray(list) &&
      list.length > 0 &&
      IDENTITY_KEYS.some((key) => list.every((element) => isObject(element) && Object.hasOwn(element, key)))
    return known || identified
  })

/** A card's or preset's permissions for its panels (spec/HTML-MESSAGES.md §3.4): SetHtmlApproval's. */
const HTML_APPROVALS = ["html_scripts_approved", "html_network_approved"] as const

/**
 * `next` with the panel permissions `ours` has: a merge, a restored revision or a new version
 * of a file neither grants nor takes them, since they're for the card, not for any one text.
 */
export const withHtmlApprovals = (ours: Doc, next: Doc): Doc => {
  const doc: Record<string, unknown> = { ...next }
  for (const key of HTML_APPROVALS) {
    if (ours[key] === true) doc[key] = true
    else delete doc[key]
  }
  return doc as Doc
}

/** Top-level fields a draft never changes: each changes through its own action, or never. */
const PROTECTED: Partial<Record<EntityKind, ReadonlySet<string>>> = {
  card: new Set([
    "schema_version",
    "avatar_media_id",
    "avatar_crop",
    "asset_media_ids",
    "assets",
    "regex_approved",
    ...HTML_APPROVALS
  ]),
  preset: new Set(["schema_version", "regex_approved", ...HTML_APPROVALS]),
  // A slot's link changes only by picking, saving as or unlinking a shared note.
  note: new Set(["schema_version", "owner", "link"]),
  workflow: new Set(["schema_version"])
}

/**
 * Protected fields (above) of `doc` that hold neither side's value: a resolved merge can keep
 * one side's avatar or owner, never put another there.
 */
export const protectedChanges = (kind: EntityKind, doc: Doc, sides: ReadonlyArray<Doc>) =>
  [...(PROTECTED[kind] ?? [])].filter(
    (key) => !sides.some((side) => canonicalJson(side[key]) === canonicalJson(doc[key]))
  )

export interface DraftContent {
  readonly field: string
  readonly content: string
}

interface FieldProblem {
  readonly field: string
  readonly message: string
  /** What the field was in is gone, such as a deleted prompt's text. */
  readonly orphan: boolean
}

/**
 * The head with the drafts applied: values first, shallowest first, then texts, so a text
 * in a prompt that a value draft added lands in it. The head isn't changed.
 */
export const applyDrafts = (kind: EntityKind, head: Doc, drafts: ReadonlyArray<DraftContent>) => {
  let doc: Doc = head
  const owned = new WeakSet<object>()
  const problems: Array<FieldProblem> = []
  const parsed = drafts.flatMap((draft) => {
    if (isHeldField(draft.field)) return []
    const field = parseField(draft.field)
    if (field === null) {
      problems.push({ field: draft.field, message: "This isn't a field of a document.", orphan: false })
      return []
    }
    if (PROTECTED[kind]?.has(String(field.path[0]))) {
      problems.push({ field: draft.field, message: "This changes through its own action, not an edit.", orphan: false })
      return []
    }
    return [{ ...field, draft }]
  })
  const ordered = parsed.sort((a, b) =>
    a.kind !== b.kind ? (a.kind === "value" ? -1 : 1) : a.path.length - b.path.length
  )
  for (const { kind: fieldKind, path, draft } of ordered) {
    const problem = (message: string, orphan = false) => problems.push({ field: draft.field, message, orphan })
    if (indexIntoIdentified(kind, doc, path)) {
      problem("This names a list's element by its place; elements with ids are named by their id.")
      continue
    }
    let value: unknown = draft.content
    if (fieldKind === "value") {
      try {
        value = draft.content === "undefined" ? undefined : JSON.parse(draft.content)
      } catch {
        problem("This value isn't valid.")
        continue
      }
      if (hasForbiddenKey(value)) {
        problem("This value has a key that isn't allowed.")
        continue
      }
    } else {
      const current = getAt(doc, path)
      if (current !== undefined && typeof current !== "string") {
        problem("This field isn't text.")
        continue
      }
    }
    const { doc: nextDoc, refusal } = setAtCow(doc, path, value, owned)
    doc = nextDoc
    if (refusal !== null) problem(`This field can't be changed: ${refusal.reason}.`, refusal.orphan)
  }
  return { doc, problems }
}

/**
 * `doc` with values put at paths, protected fields included: for a merge the user resolved
 * by hand, which the server validates whole. Undefined removes. Returns null if a path has no place.
 */
export const withValues = (doc: Doc, values: ReadonlyArray<{ readonly path: FieldPath; readonly value: unknown }>) => {
  let copy: Doc = doc
  const owned = new WeakSet<object>()
  for (const { path, value } of values) {
    const result = setAtCow(copy, path, value, owned)
    if (result.refusal !== null) return null
    copy = result.doc
  }
  return copy
}

const SCHEMAS = {
  card: CardDoc,
  preset: PresetDoc,
  note: NoteDoc,
  lorebook: LorebookDoc,
  workflow: WorkflowDoc
} as const

/** Whether documents of this kind have a schema to be checked against. */
export const hasSchema = (kind: EntityKind): kind is keyof typeof SCHEMAS => Object.hasOwn(SCHEMAS, kind)

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()

/**
 * The document as its kind's schema reads it, so what's stored is what the schema allows;
 * keys the schema doesn't know are dropped. Problems name their paths, at most 20.
 */
export const validateDoc = (
  kind: EntityKind,
  doc: unknown
):
  | { readonly ok: true; readonly doc: Doc }
  | { readonly ok: false; readonly problems: ReadonlyArray<string>; readonly paths: ReadonlyArray<FieldPath> } => {
  if (!hasSchema(kind)) return { ok: false, problems: [`A ${kind} can't be edited yet.`], paths: [] }
  const result = Schema.decodeUnknownResult(SCHEMAS[kind] as Schema.Codec<unknown, unknown>)(doc)
  if (Result.isSuccess(result)) {
    if (kind === "workflow") {
      const workflowIssues = validateWorkflowDoc(result.success as WorkflowDoc).slice(0, 20)
      if (workflowIssues.length > 0) {
        return {
          ok: false,
          problems: workflowIssues.map(
            (issue) => `${issue.path.map(String).join(".") || "the document"}: ${issue.message}`
          ),
          paths: workflowIssues.map((issue) => issue.path)
        }
      }
    }
    return {
      ok: true,
      doc: (kind === "preset" ? withMain(result.success as PresetDoc) : result.success) as Doc
    }
  }
  const issues = formatIssues(result.failure.issue).issues.slice(0, 20)
  return {
    ok: false,
    problems: issues.map((issue) => `${(issue.path ?? []).map(String).join(".") || "the document"}: ${issue.message}`),
    paths: issues.map((issue) =>
      (issue.path ?? []).map((segment) => (typeof segment === "number" ? segment : String(segment)))
    )
  }
}

/**
 * Values the schema reads in an older shape and keeps in the current one, by kind and path: a
 * draft holding the older shape (saved before the change) isn't dropped by the rewrite.
 */
const OLDER_SHAPES: Partial<Record<EntityKind, ReadonlyArray<{ path: FieldPath; read: (value: unknown) => unknown }>>> =
  {
    note: [{ path: ["condition"], read: upgradedCondition }]
  }

/**
 * Drafts the schema would drop from the document, such as text at a key it doesn't know:
 * saving them would end the draft and keep nothing of it.
 */
export const droppedDrafts = (kind: EntityKind, applied: Doc, valid: Doc, drafts: ReadonlyArray<DraftContent>) =>
  drafts.filter(({ field }) => {
    const parsed = parseField(field)
    if (parsed === null) return false
    const older = OLDER_SHAPES[kind]?.find((shape) => canonicalJson(shape.path) === canonicalJson(parsed.path))
    const value = getAt(applied, parsed.path)
    return canonicalJson(older ? older.read(value) : value) !== canonicalJson(getAt(valid, parsed.path))
  })

/** JSON with object keys sorted, for comparing values whatever their key order. */
export const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    isObject(inner)
      ? Object.fromEntries(
          Object.keys(inner)
            .sort()
            .map((key) => [key, inner[key]])
        )
      : inner
  ) ?? "undefined"

/**
 * Whether a preset or card keeps its regex approval through a change that isn't the user's own
 * typing (a merge, a restored revision): only if it had it, and the scripts are the ones
 * it had (DESIGN §11). Approval is gained only by approving.
 */
export const keepsRegexApproval = (ours: Doc, next: Doc) =>
  ours.regex_approved === true && canonicalJson(ours.regex) === canonicalJson(next.regex)

/**
 * The agent's permission to edit a note, a card module or a card's field is given only by the
 * user setting it (DESIGN §4.1a): anything else (a restore, a merge, a resolved update) keeps it off where
 * the head has it off.
 */
export const withoutGrantedAgentEdits = (kind: EntityKind, ours: Doc, next: Doc): Doc => {
  if (kind === "note") {
    return next.agent_editable === true && ours.agent_editable !== true ? { ...next, agent_editable: false } : next
  }
  if (kind !== "card") return next
  // A field the agent may change (`agent_editable_fields`) is one the head already lets it.
  if (Array.isArray(next.agent_editable_fields)) {
    const granted = new Set(Array.isArray(ours.agent_editable_fields) ? ours.agent_editable_fields : [])
    const kept = next.agent_editable_fields.filter((field: unknown) => granted.has(field))
    if (kept.length !== next.agent_editable_fields.length) {
      const { agent_editable_fields: _, ...rest } = next
      next = kept.length ? { ...rest, agent_editable_fields: kept } : rest
    }
  }
  if (!Array.isArray(next.modules)) return next
  const allowed = new Set(
    (Array.isArray(ours.modules) ? ours.modules : []).flatMap((module: unknown) =>
      isObject(module) && module.agent_editable === true ? [module.id] : []
    )
  )
  return {
    ...next,
    modules: next.modules.map((module: unknown) =>
      isObject(module) && module.agent_editable === true && !allowed.has(module.id)
        ? { ...module, agent_editable: false }
        : module
    )
  }
}

/** A card made from scratch: its name, and every field empty. */
export const newCardDoc = (name: string): CardDoc => ({
  schema_version: CARD_SCHEMA_VERSION,
  name,
  description: "",
  personality: "",
  scenario: "",
  first_mes: "",
  mes_example: "",
  alternate_greetings: [],
  group_only_greetings: [],
  system_prompt: "",
  post_history_instructions: "",
  creator_notes: "",
  tags: [],
  creator: "",
  character_version: "",
  avatar_media_id: null,
  extensions: {}
})

/** Where a new note goes (DESIGN §4.1): the end of the tail, as the system. */
const NEW_NOTE_PLACEMENT = { mode: "section", section: "tail_end", role: "system" } as const

/**
 * A new note on a card, off in chats until switched on there; with `link`, a slot showing
 * that shared note.
 */
export const newCardNote = (card: EntityId, title: string, link?: EntityId): NoteDoc => ({
  schema_version: NOTE_SCHEMA_VERSION,
  title,
  content: "",
  placement: NEW_NOTE_PLACEMENT,
  owner: { card },
  exportable: true,
  agent_editable: false,
  ...(link ? { link } : {})
})

/** A new note of a chat's own; with `link`, a slot showing that shared note. */
export const newChatNote = (chat: ChatId, title: string, link?: EntityId): NoteDoc => ({
  schema_version: NOTE_SCHEMA_VERSION,
  title,
  content: "",
  placement: NEW_NOTE_PLACEMENT,
  owner: { chat },
  exportable: false,
  agent_editable: false,
  ...(link ? { link } : {})
})

/** A shared named note (DESIGN §4.1): a named text a note slot can link to, global for now. */
export const newSharedNote = (title: string, content: string): NoteDoc => ({
  schema_version: NOTE_SCHEMA_VERSION,
  title,
  content,
  placement: NEW_NOTE_PLACEMENT,
  owner: { shared: "global" },
  exportable: false,
  agent_editable: false
})
