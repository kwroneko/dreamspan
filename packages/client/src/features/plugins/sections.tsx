// A plugin's own "Settings" card on its Settings → Plugins page (client:settingsSections).
// Only the plugin host (plugins.tsx) registers entries, each under its plugin's route id.
import type { ComponentType } from "react"
import { useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"
import type { PluginSettingsV1, SettingWriteV1 } from "../../../../plugin-api/src/client.ts"
import { useAction, type ActionResult } from "../../actions.tsx"
import { AppClient } from "../../rpc.ts"
import { makeRegistry } from "../../registry.ts"

export interface SettingsSection {
  /** The plugin's route id, `<instance|user>~<plugin id>`: one card per plugin. */
  readonly id: string
  readonly component: ComponentType
}
export const settingsSections = makeRegistry<SettingsSection>()
export const sectionId = (target: { readonly scope: "instance" | "user"; readonly id: string }) =>
  `${target.scope}~${target.id}`
const settingsKey = (target: { readonly scope: "instance" | "user"; readonly id: string }) =>
  `plugin-settings:${sectionId(target)}`
/** The plugin's keys and values; the RPC atom family makes this one atom per plugin. */
export const sectionSettingsAtom = (target: { readonly scope: "instance" | "user"; readonly id: string }) =>
  AppClient.query(
    "GetPluginSettings",
    { scope: target.scope, id: target.id },
    { reactivityKeys: [settingsKey(target)] }
  )

/** A save's result for the plugin: the new revision, or why not, without the server's error text. */
export const settingWrite = (written: ActionResult<number>): SettingWriteV1 =>
  written.ok
    ? { ok: true, revision: written.value }
    : {
        ok: false,
        reason:
          written.error.tag === "StaleWrite"
            ? "changed"
            : written.error.tag === "PluginRejected" && written.error.message === "This value isn't accepted."
              ? "invalid"
              : "unavailable"
      }

type Target = { readonly scope: "instance" | "user"; readonly id: string }
type SettingsList = PluginSettingsV1["list"]
type SaveSetting = (input: {
  readonly key: string
  readonly value: unknown
  readonly expectedRevision: number
}) => Promise<ActionResult<number>>

/**
 * The context a card receives. `live` is the plugin's tab-local state: once the tab revoked the
 * plugin, a context it kept still reads but no longer writes.
 */
export const settingsContext = (
  state: { readonly ready: boolean; readonly pending: boolean; readonly list: SettingsList },
  live: () => boolean,
  save: SaveSetting
): PluginSettingsV1 =>
  Object.freeze({
    ...state,
    get: (name: string) => state.list.find((setting) => setting.key === name),
    // Against the revision this render read, unless the plugin names one.
    set: async (name: string, value: unknown, revision?: number): Promise<SettingWriteV1> =>
      live()
        ? settingWrite(
            await save({
              key: name,
              value,
              expectedRevision: revision ?? state.list.find((setting) => setting.key === name)?.revision ?? 0
            })
          )
        : { ok: false, reason: "unavailable" }
  })

/** The settings context handed to a plugin's card: only that plugin's registered keys. */
export function usePluginSettings(target: Target, live: () => boolean): PluginSettingsV1 {
  const key = settingsKey(target)
  const result = useAtomValue(sectionSettingsAtom(target))
  const action = useAction()
  return settingsContext(
    {
      ready: !AsyncResult.isInitial(result),
      pending: action.pending,
      list: AsyncResult.isSuccess(result) ? result.value : []
    },
    live,
    (input) =>
      action.run((client) => client("SetPluginSetting", { scope: target.scope, id: target.id, ...input }), [key])
  )
}
