// Dedicated RPC group for Story Workflows, live built-in workflow/preset registries,
// and account-level slot bindings (spec/WORKFLOWS.md §3, §9). Kept separate from
// AppCoreApi to avoid TypeScript's instantiation-depth limit (TS2589).
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { BinItem } from "./bin.ts"
import { PresetDoc } from "./docs/preset.ts"
import { WorkflowDoc } from "./docs/workflow.ts"
import { InvalidDocument, LibraryLabel } from "./editorApi.ts"
import { NotFound, ServerError } from "./errors.ts"
import { LibraryRef, RefId } from "./library.ts"
import {
  ModelSlotBindingValue,
  PresetSlotBindingValue,
  SlotBindingsDoc,
  ToolSlotBindingValue
} from "./workflowResolution.ts"

const BuiltinIdInput = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
const SlotScopeKeyInput = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

export const BuiltinWorkflowInfo = Schema.Struct({
  id: Schema.String,
  ref: Schema.String,
  label: Schema.String,
  description: Schema.String,
  order: Schema.Int,
  doc: WorkflowDoc,
  docHash: Schema.String
})
export type BuiltinWorkflowInfo = typeof BuiltinWorkflowInfo.Type

export const BuiltinPresetInfo = Schema.Struct({
  id: Schema.String,
  ref: Schema.String,
  label: Schema.String,
  description: Schema.String,
  order: Schema.Int,
  doc: PresetDoc,
  docHash: Schema.String
})
export type BuiltinPresetInfo = typeof BuiltinPresetInfo.Type

const Errors = [NotFound, ServerError] as const

export class WorkflowApi extends RpcGroup.make(
  /** Live code-backed built-in Story Workflows in display order. */
  Rpc.make("ListBuiltinWorkflows", {
    payload: {},
    success: Schema.Array(BuiltinWorkflowInfo),
    error: ServerError
  }),
  /** One live built-in Story Workflow by bare ID (`"plain"`) or full ref (`"builtin:plain"`). */
  Rpc.make("GetBuiltinWorkflow", {
    payload: { id: BuiltinIdInput },
    success: BuiltinWorkflowInfo,
    error: Schema.Union([...Errors])
  }),
  /** Live code-backed built-in Prompt Presets in display order. */
  Rpc.make("ListBuiltinPresets", {
    payload: {},
    success: Schema.Array(BuiltinPresetInfo),
    error: ServerError
  }),
  /** One live built-in Prompt Preset by bare ID (`"default"`) or full ref (`"builtin:default"`). */
  Rpc.make("GetBuiltinPreset", {
    payload: { id: BuiltinIdInput },
    success: BuiltinPresetInfo,
    error: Schema.Union([...Errors])
  }),
  /** Creates a new editable Library workflow from the starter template (or a supplied valid `WorkflowDoc`). */
  Rpc.make("CreateWorkflow", {
    payload: {
      label: LibraryLabel,
      doc: Schema.optionalKey(WorkflowDoc)
    },
    success: LibraryRef,
    error: Schema.Union([InvalidDocument, ...Errors])
  }),
  /** Moves an editable Library workflow to the recycle bin. */
  Rpc.make("DeleteWorkflow", {
    payload: { refId: RefId },
    success: BinItem,
    error: Schema.Union([...Errors])
  }),
  /**
   * Duplicates a live built-in workflow into an editable Library workflow (`origin_ref = "builtin:<id>@<docHash>"`),
   * optionally copying any account custom-slot bindings stored for that built-in onto the new entity.
   */
  Rpc.make("DuplicateBuiltinWorkflow", {
    payload: {
      id: BuiltinIdInput,
      label: Schema.optionalKey(LibraryLabel),
      copyCustomBindings: Schema.optionalKey(Schema.Boolean)
    },
    success: LibraryRef,
    error: Schema.Union([...Errors])
  }),
  /** Duplicates a live built-in preset into an editable Library preset (`origin_ref = "builtin:<id>@<docHash>"`). */
  Rpc.make("DuplicateBuiltinPreset", {
    payload: {
      id: BuiltinIdInput,
      label: Schema.optionalKey(LibraryLabel)
    },
    success: LibraryRef,
    error: Schema.Union([...Errors])
  }),
  /**
   * Whether this server has the JavaScript tool-call settings (spec/JAVASCRIPT.md §3), and why
   * scripts can't run on it now: a sentence without its period, absent while they can. Without the
   * settings it's there too: a mode chosen while they were there is still refused, and says so.
   */
  Rpc.make("GetJavaScriptSettings", {
    payload: {},
    success: Schema.Struct({ enabled: Schema.Boolean, unavailable: Schema.optionalKey(Schema.String) })
  }),
  /** Returns the authenticated user's account-level slot bindings (`workflow.slot_bindings`). */
  Rpc.make("GetSlotBindings", {
    payload: {},
    success: SlotBindingsDoc,
    error: ServerError
  }),
  /** Sets or clears (`picks: null`) an account-level Model slot binding. */
  Rpc.make("SetSlotModelBinding", {
    payload: {
      scopeKey: SlotScopeKeyInput,
      picks: Schema.NullOr(ModelSlotBindingValue)
    },
    success: SlotBindingsDoc,
    error: Schema.Union([...Errors])
  }),
  /** Sets or clears (`binding: null`) an account-level Preset slot binding. */
  Rpc.make("SetSlotPresetBinding", {
    payload: {
      scopeKey: SlotScopeKeyInput,
      binding: Schema.NullOr(PresetSlotBindingValue)
    },
    success: SlotBindingsDoc,
    error: Schema.Union([...Errors])
  }),
  /** Sets or clears (`items: null`) an account-level Tool slot binding. */
  Rpc.make("SetSlotToolBinding", {
    payload: {
      scopeKey: SlotScopeKeyInput,
      items: Schema.NullOr(ToolSlotBindingValue)
    },
    success: SlotBindingsDoc,
    error: Schema.Union([...Errors])
  })
) {}
