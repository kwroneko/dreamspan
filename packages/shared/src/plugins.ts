// Plugin management is user initiated. No content/import field enables executable code.
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { Forbidden, ServerError, StaleWrite } from "./errors.ts"

export const PluginId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/))
export const PluginCommit = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))
const PluginScope = Schema.Literals(["instance", "user"])
const Entry = Schema.NullOr(
  Schema.String.check(Schema.isPattern(/^(?!\/)(?!.*(?:^|\/)\.\.?\/)[a-zA-Z0-9_./-]+\.(?:ts|tsx|js|mjs)$/))
)
/**
 * A saved setting a plugin declares in its manifest, without any server code: one value per
 * account. `key` is the plugin's own short name; the checker refuses duplicates, defaults that the
 * declared type refuses, and more than {@link MAX_DECLARED_SETTINGS} keys.
 */
const declared = {
  key: Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9_.-]{0,63}$/)),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))
}
export const PluginSettingDeclaration = Schema.Union([
  Schema.Struct({ ...declared, type: Schema.Literal("boolean"), default: Schema.Boolean }),
  Schema.Struct({
    ...declared,
    type: Schema.Literal("number"),
    default: Schema.Finite,
    min: Schema.optionalKey(Schema.Finite),
    max: Schema.optionalKey(Schema.Finite),
    integer: Schema.optionalKey(Schema.Boolean)
  }),
  Schema.Struct({
    ...declared,
    type: Schema.Literal("string"),
    default: Schema.String,
    maxLength: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65536 }))
  }),
  Schema.Struct({
    ...declared,
    type: Schema.Literal("choice"),
    default: Schema.String,
    options: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(50)
    )
  })
])
export type PluginSettingDeclaration = typeof PluginSettingDeclaration.Type
export const MAX_DECLARED_SETTINGS = 32
/** The schema every saved value of a declared setting must pass. */
export const declaredSettingSchema = (declaration: PluginSettingDeclaration): Schema.Schema<unknown> => {
  switch (declaration.type) {
    case "boolean":
      return Schema.Boolean as Schema.Schema<unknown>
    case "number": {
      const { min, max, integer } = declaration
      return Schema.Finite.check(
        Schema.makeFilter(
          (value: number) =>
            (!integer || Number.isInteger(value)) &&
            (min === undefined || value >= min) &&
            (max === undefined || value <= max)
        )
      ) as Schema.Schema<unknown>
    }
    case "string":
      return Schema.String.check(Schema.isMaxLength(declaration.maxLength)) as Schema.Schema<unknown>
    case "choice":
      return Schema.Literals(declaration.options) as Schema.Schema<unknown>
  }
}
/** Why a manifest's settings declaration can't be used, or null when it can. */
export const settingDeclarationProblem = (settings: ReadonlyArray<PluginSettingDeclaration>): string | null => {
  if (settings.length > MAX_DECLARED_SETTINGS) return `A plugin can declare at most ${MAX_DECLARED_SETTINGS} settings.`
  const keys = new Set<string>()
  for (const setting of settings) {
    if (keys.has(setting.key)) return `The setting "${setting.key}" is declared twice.`
    keys.add(setting.key)
    if (
      setting.type === "number" &&
      setting.min !== undefined &&
      setting.max !== undefined &&
      setting.min > setting.max
    )
      return `The setting "${setting.key}" has a minimum above its maximum.`
    if (setting.type === "choice" && new Set(setting.options).size !== setting.options.length)
      return `The setting "${setting.key}" lists an option twice.`
    if (!Schema.is(declaredSettingSchema(setting))(setting.default))
      return `The default of the setting "${setting.key}" isn't one of its accepted values.`
  }
  return null
}
export const PluginManifest = Schema.Struct({
  id: PluginId,
  name: Schema.String.check(Schema.isMaxLength(120)),
  api: Schema.Literal(1),
  server: Entry,
  worker: Entry,
  client: Entry,
  surfaces: Schema.Array(Schema.String.check(Schema.isMaxLength(100))),
  overrides: Schema.Array(Schema.String),
  network: Schema.Boolean,
  replaces: Schema.Array(Schema.String),
  base: Schema.NullOr(Schema.Struct({ app: Schema.String, path: Schema.String, sha256: Schema.String })),
  /** Saved settings, one value per account, for the plugin's settings section (no server code needed). */
  settings: Schema.optionalKey(Schema.Array(PluginSettingDeclaration))
})
export type PluginManifest = typeof PluginManifest.Type
export const PluginPin = Schema.Struct({
  commit: PluginCommit,
  enabledAt: Schema.Number,
  enabledBy: Schema.String,
  previousCommit: Schema.optionalKey(PluginCommit),
  enabledCommits: Schema.optionalKey(Schema.Array(PluginCommit)),
  suspended: Schema.optionalKey(Schema.Struct({ reason: Schema.String, at: Schema.Number, appStamp: Schema.String })),
  sessionTrust: Schema.optionalKey(Schema.Struct({ workshop: Schema.String, until: Schema.Number }))
})
export type PluginPin = typeof PluginPin.Type
export const PluginPins = Schema.Record(PluginId, PluginPin)
export type PluginPins = typeof PluginPins.Type
export const PluginReport = Schema.Struct({
  commit: PluginCommit,
  appStamp: Schema.String,
  ok: Schema.Boolean,
  step: Schema.Literals(["snapshot", "manifest", "types", "bundle", "probe", "tests", "activate", "ready"]),
  message: Schema.String,
  at: Schema.Number,
  cached: Schema.optionalKey(Schema.Boolean),
  steps: Schema.optionalKey(Schema.Array(Schema.Struct({ step: Schema.String, ok: Schema.Boolean })))
})
export type PluginReport = typeof PluginReport.Type
export class PluginRejected extends Schema.TaggedError<PluginRejected>()("PluginRejected", {
  message: Schema.String
}) {}
export const PluginData = Schema.Struct({
  key: Schema.String,
  value: Schema.Unknown,
  revision: Schema.Int,
  updatedAt: Schema.Number
})
/**
 * A setting key a plugin registered under its own id (`<id>/name`) and the current value for the
 * signed-in account (`user`) or the whole app (`app`). `value` is null until something is saved.
 * A key declared in the manifest has its bare name, a `label` and a `default`, which is also its
 * `value` until something is saved.
 */
export const PluginSetting = Schema.Struct({
  key: Schema.String,
  scope: Schema.Literals(["user", "app"]),
  value: Schema.Unknown,
  revision: Schema.Int,
  writable: Schema.Boolean,
  label: Schema.optionalKey(Schema.String),
  default: Schema.optionalKey(Schema.Unknown)
})
export type PluginSetting = typeof PluginSetting.Type
const PluginTarget = { scope: PluginScope, id: PluginId }
const PluginVersion = { ...PluginTarget, commit: PluginCommit }
export const BuiltinPart = Schema.Struct({
  registry: Schema.String,
  id: Schema.String,
  label: Schema.String,
  copyable: Schema.Boolean,
  reason: Schema.String,
  replacedBy: Schema.Array(Schema.Struct(PluginTarget))
})
export const BuiltinComparison = Schema.Struct({
  changed: Schema.Boolean,
  available: Schema.Boolean,
  files: Schema.Array(Schema.Struct({ path: Schema.String, before: Schema.String, current: Schema.String }))
})
export const CopyBuiltinResult = Schema.Struct({ ...PluginVersion, report: PluginReport })
export const PluginView = Schema.Struct({
  ...PluginTarget,
  commit: Schema.NullOr(PluginCommit),
  manifest: Schema.NullOr(PluginManifest),
  pin: Schema.NullOr(PluginPin),
  report: Schema.NullOr(PluginReport)
})
export const PluginDetails = Schema.Struct({
  ...PluginView.fields,
  revision: Schema.Int,
  original: Schema.optionalKey(Schema.NullOr(BuiltinComparison)),
  versions: Schema.Array(
    Schema.Struct({ commit: PluginCommit, message: Schema.String, manifest: Schema.NullOr(PluginManifest) })
  ),
  /** `setting`: a declared setting's saved values (its key is the setting's name). */
  data: Schema.NullOr(
    Schema.Array(Schema.Struct({ key: Schema.String, bytes: Schema.Int, setting: Schema.optionalKey(Schema.Boolean) }))
  )
})
const PluginFiles = Schema.Record(Schema.String, Schema.String)
const Error = Schema.Union([PluginRejected, Forbidden, ServerError, StaleWrite])
export class PluginApi extends RpcGroup.make(
  Rpc.make("ListBuiltinParts", { success: Schema.Array(BuiltinPart), error: Error }),
  Rpc.make("CopyBuiltin", {
    payload: { registry: Schema.String, id: Schema.String, pluginId: PluginId },
    success: CopyBuiltinResult,
    error: Error
  }),
  Rpc.make("ListPlugins", { success: Schema.Array(PluginView), error: Error }),
  Rpc.make("GetPlugin", { payload: PluginTarget, success: PluginDetails, error: Error }),
  // Local source only; registry fetch/merge and archive imports belong to later units.
  Rpc.make("CreatePlugin", { payload: { ...PluginTarget, files: PluginFiles }, success: PluginCommit, error: Error }),
  Rpc.make("CommitPlugin", {
    payload: { ...PluginTarget, files: PluginFiles, message: Schema.String },
    success: PluginCommit,
    error: Error
  }),
  Rpc.make("PluginLog", {
    payload: PluginTarget,
    success: Schema.Array(Schema.Struct({ commit: PluginCommit, message: Schema.String })),
    error: Error
  }),
  Rpc.make("PluginDiff", {
    payload: { ...PluginTarget, before: PluginCommit, after: PluginCommit },
    success: Schema.Array(Schema.String),
    error: Error
  }),
  Rpc.make("CheckPlugin", { payload: PluginVersion, success: PluginReport, error: Error }),
  Rpc.make("EnablePlugin", {
    payload: { ...PluginVersion, consent: Schema.Literal(true), expectedRevision: Schema.optionalKey(Schema.Int) },
    success: PluginReport,
    error: Error
  }),
  Rpc.make("PinPluginCommit", {
    payload: { ...PluginVersion, consent: Schema.Literal(true), expectedRevision: Schema.optionalKey(Schema.Int) },
    success: PluginReport,
    error: Error
  }),
  Rpc.make("GoBackPlugin", {
    payload: { ...PluginTarget, expectedRevision: Schema.Int },
    success: PluginReport,
    error: Error
  }),
  Rpc.make("DisablePlugin", { payload: PluginTarget, success: Schema.Void, error: Error }),
  Rpc.make("DeletePluginData", { payload: PluginTarget, success: Schema.Void, error: Error }),
  /** The plugin's own registered setting keys, for its settings section; empty while it is off. */
  Rpc.make("GetPluginSettings", { payload: PluginTarget, success: Schema.Array(PluginSetting), error: Error }),
  /** Writes one of the plugin's own keys; StaleWrite when `expectedRevision` is not the stored one. */
  Rpc.make("SetPluginSetting", {
    payload: { ...PluginTarget, key: Schema.String, value: Schema.Unknown, expectedRevision: Schema.Int },
    success: Schema.Int,
    error: Error
  }),
  Rpc.make("ListClientPlugins", {
    success: Schema.Array(Schema.Struct({ ...PluginVersion, manifest: PluginManifest })),
    error: Error
  })
) {}
