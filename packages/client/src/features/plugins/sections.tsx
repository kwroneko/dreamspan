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

/** The settings context handed to a plugin's card: only that plugin's registered keys. */
export function usePluginSettings(target: {
  readonly scope: "instance" | "user"
  readonly id: string
}): PluginSettingsV1 {
  const key = settingsKey(target)
  const result = useAtomValue(sectionSettingsAtom(target))
  const action = useAction()
  const list = AsyncResult.isSuccess(result) ? result.value : []
  return Object.freeze({
    ready: !AsyncResult.isInitial(result),
    pending: action.pending,
    list,
    get: (name: string) => list.find((setting) => setting.key === name),
    // Against the revision this render read, unless the plugin names one.
    set: async (name: string, value: unknown, revision?: number): Promise<SettingWriteV1> =>
      settingWrite(
        await action.run(
          (client) =>
            client("SetPluginSetting", {
              scope: target.scope,
              id: target.id,
              key: name,
              value,
              expectedRevision: revision ?? list.find((setting) => setting.key === name)?.revision ?? 0
            }),
          [key]
        )
      )
  })
}
