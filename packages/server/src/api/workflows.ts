// Client RPC handlers for Story Workflows, live built-in workflow/preset registries,
// and account-level slot bindings (@dreamspan/shared/workflowApi.ts).
import { CurrentUser } from "@dreamspan/shared/api.ts"
import { getBuiltinPreset, listBuiltinPresets } from "@dreamspan/shared/builtins/presets.ts"
import { getBuiltinWorkflow, listBuiltinWorkflows } from "@dreamspan/shared/builtins/workflows.ts"
import { PRESET_SCHEMA_VERSION } from "@dreamspan/shared/docs/preset.ts"
import { newWorkflowDoc, WORKFLOW_SCHEMA_VERSION } from "@dreamspan/shared/docs/workflow.ts"
import { validateDoc } from "@dreamspan/shared/editing.ts"
import { InvalidDocument } from "@dreamspan/shared/editorApi.ts"
import { NotFound } from "@dreamspan/shared/errors.ts"
import type { WorkflowApi } from "@dreamspan/shared/workflowApi.ts"
import { Effect } from "effect"
import { javaScriptAvailability } from "../agent/javascript/availability.ts"
import { CacheWarmth } from "../chat/CacheWarmth.ts"
import { Notices } from "../chat/Notices.ts"
import { AppConfig } from "../config.ts"
import { Reader, Writer } from "../db/Database.ts"
import { internal } from "./internal.ts"

export const makeWorkflowHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const notices = yield* Notices
  const warmth = yield* CacheWarmth
  const config = yield* AppConfig
  const userId = Effect.map(CurrentUser, (user) => user.id)

  return {
    ListBuiltinWorkflows: () => Effect.succeed([...listBuiltinWorkflows()]),

    GetBuiltinWorkflow: ({ id }) => {
      const found = getBuiltinWorkflow(id)
      return found ? Effect.succeed(found) : Effect.fail(new NotFound({ entity: "builtin workflow", id }))
    },

    ListBuiltinPresets: () => Effect.succeed([...listBuiltinPresets()]),

    GetBuiltinPreset: ({ id }) => {
      const found = getBuiltinPreset(id)
      return found ? Effect.succeed(found) : Effect.fail(new NotFound({ entity: "builtin preset", id }))
    },

    CreateWorkflow: ({ label, doc }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const candidate = doc ?? newWorkflowDoc()
        const valid = validateDoc("workflow", candidate)
        if (!valid.ok) return yield* new InvalidDocument({ problems: valid.problems })
        const { ref } = yield* writer.CreateEntity({
          userId: id,
          kind: "workflow",
          label,
          subtitle: "",
          doc: valid.doc,
          schemaVersion: WORKFLOW_SCHEMA_VERSION,
          origin: "user",
          sourcePath: null
        })
        notices.publish(id, { _tag: "LibraryChanged" })
        return ref
      }).pipe(internal("CreateWorkflow")),

    DeleteWorkflow: ({ refId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const ref = yield* reader.GetLibraryRef({ userId: id, refId })
        if (ref.kind !== "workflow") return yield* new NotFound({ entity: "workflow", id: refId })
        const item = yield* writer.DeleteEntity({ userId: id, entityId: ref.entityId })
        notices.publish(id, { _tag: "LibraryChanged" })
        yield* warmth.refreshUser(id, true)
        return item
      }).pipe(internal("DeleteWorkflow")),

    DuplicateBuiltinWorkflow: ({ id, label, copyCustomBindings }) =>
      Effect.gen(function* () {
        const owner = yield* userId
        const ref = yield* writer.DuplicateBuiltinWorkflow({
          userId: owner,
          id,
          ...(label === undefined ? {} : { label }),
          ...(copyCustomBindings === undefined ? {} : { copyCustomBindings })
        })
        notices.publish(owner, { _tag: "LibraryChanged" })
        return ref
      }).pipe(internal("DuplicateBuiltinWorkflow")),

    DuplicateBuiltinPreset: ({ id, label }) =>
      Effect.gen(function* () {
        const owner = yield* userId
        const builtin = getBuiltinPreset(id)
        if (!builtin) return yield* new NotFound({ entity: "builtin preset", id })
        const { ref } = yield* writer.CreateEntity({
          userId: owner,
          kind: "preset",
          label: label ?? `${builtin.label} (copy)`,
          subtitle: "",
          doc: builtin.doc,
          schemaVersion: PRESET_SCHEMA_VERSION,
          origin: "user",
          originRef: `${builtin.ref}@${builtin.docHash}`,
          sourcePath: null
        })
        notices.publish(owner, { _tag: "LibraryChanged" })
        return ref
      }).pipe(internal("DuplicateBuiltinPreset")),

    GetJavaScriptSettings: () =>
      config.javaScriptTools
        ? Effect.map(javaScriptAvailability(config), (now) =>
            now.available ? { enabled: true } : { enabled: true, unavailable: now.reason }
          )
        : Effect.succeed({ enabled: false }),

    GetSlotBindings: () =>
      Effect.flatMap(userId, (id) => reader.GetSlotBindings({ userId: id })).pipe(internal("GetSlotBindings")),

    SetSlotModelBinding: ({ scopeKey, picks }) =>
      Effect.flatMap(userId, (id) =>
        writer.SetSlotModelBinding({ userId: id, scopeKey, picks }).pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ).pipe(internal("SetSlotModelBinding")),

    SetSlotPresetBinding: ({ scopeKey, binding }) =>
      Effect.flatMap(userId, (id) =>
        writer
          .SetSlotPresetBinding({ userId: id, scopeKey, binding })
          .pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ).pipe(internal("SetSlotPresetBinding")),

    SetSlotToolBinding: ({ scopeKey, items }) =>
      Effect.flatMap(userId, (id) =>
        writer.SetSlotToolBinding({ userId: id, scopeKey, items }).pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ).pipe(internal("SetSlotToolBinding"))
  } satisfies Parameters<typeof WorkflowApi.of>[0]
})
