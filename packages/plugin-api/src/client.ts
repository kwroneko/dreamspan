/** Browser API v1. Full plugins run as the signed-in user; these handles are not a sandbox. */
import type { ComponentType, ComponentProps, ReactNode } from "react"
export {
  Children,
  Component,
  Fragment,
  StrictMode,
  Suspense,
  cloneElement,
  createContext,
  createElement,
  createRef,
  forwardRef,
  isValidElement,
  lazy,
  memo,
  startTransition,
  use,
  useActionState,
  useCallback,
  useContext,
  useDebugValue,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useOptimistic,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  version
} from "react"
import React from "react"
export { React }
export { jsx, jsxs } from "react/jsx-runtime"
export { default } from "react"

export type {
  DisplayRegistryV1,
  DisplayTransformV1,
  DisplayScriptListV1,
  DisplayInputV1,
  DisplayResultV1,
  DisplayListContextV1,
  TimelineTransformV1,
  TimelineInputV1,
  TimelineRowV1
} from "./display.ts"
import type { DisplayRegistryV1, DisplayTransformV1, DisplayScriptListV1, TimelineTransformV1 } from "./display.ts"

export interface DraftControl {
  /** Appends to the current draft, including its normal browser backup and server saving. */
  readonly append: (text: string) => void
}
export interface ComposerContext {
  readonly draft: DraftControl
  readonly compact: boolean
  readonly busy: boolean
  readonly ready: boolean
}
export interface ComposerEntry {
  readonly id: string
  readonly order: number
  readonly placement: "tools" | "banner" | "strip"
  readonly component: ComponentType<ComposerContext>
}
export interface PanelContext {
  readonly active: boolean
  readonly chatId: string
  readonly forkId: string | null
}
export interface PanelEntry {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly order: number
  readonly component: ComponentType<PanelContext>
}
export interface RouteEntry {
  readonly id: string
  /** A top-level path below /extensions/. */
  readonly path: string
  readonly component: ComponentType
}
export interface BannerEntry {
  readonly id: string
  readonly order: number
  readonly component: ComponentType
}
/** Optional reply alerts. Receives no session, RPC client or app state. */
export interface NoticeChannelEntry {
  readonly id: string
  readonly component: ComponentType
  readonly activate: () => void
  readonly receive: () => void
}
/**
 * One of this plugin's own setting keys: a name its manifest's `settings` declares (no "/"), or,
 * for an instance plugin, a key its worker code registered as `<plugin id>/name`.
 */
export interface PluginSettingV1 {
  readonly key: string
  /** "user": the signed-in account's value. "app": one value for every account, changed only by admins. */
  readonly scope: "user" | "app"
  /** A declared key's default until a value is saved; a registered key's is null. */
  readonly value: unknown
  /** 0 until a value is saved; each save adds one. */
  readonly revision: number
  readonly writable: boolean
  /** Declared keys only: the manifest's label and default. */
  readonly label?: string
  readonly default?: unknown
}
export type SettingWriteV1 =
  | { readonly ok: true; readonly revision: number }
  /**
   * changed: saved elsewhere since it was read (the settings are read again; retry with the new
   * revision). invalid: the key's declared type or registered schema refused the value. unavailable: not one of
   * this plugin's keys, an app key for a regular account, or the plugin is off.
   */
  | { readonly ok: false; readonly reason: "changed" | "invalid" | "unavailable" }
/** Reads and writes only this plugin's own declared and registered keys, through the app's settings. */
export interface PluginSettingsV1 {
  /** False until the first read finishes. */
  readonly ready: boolean
  /** True while a save is in flight. */
  readonly pending: boolean
  readonly list: ReadonlyArray<PluginSettingV1>
  readonly get: (key: string) => PluginSettingV1 | undefined
  /** Saves against `revision`, or the revision last read for that key. */
  readonly set: (key: string, value: unknown, revision?: number) => Promise<SettingWriteV1>
}
export interface SettingsSectionContext {
  readonly settings: PluginSettingsV1
}
/** The "Settings" card on this plugin's page in Settings → Plugins. One per plugin. */
export interface SettingsSectionEntry {
  /** This plugin's own id. */
  readonly id: string
  /** Optional: one of this plugin's own client:routes paths, linked from the card as a full page. */
  readonly page?: string
  readonly component: ComponentType<SettingsSectionContext>
}
/** A page of this plugin's own in the Settings sidebar, at /settings/<plugin id>~<id>. */
export interface SettingsPageEntry {
  /** Lowercase letters, digits and dashes; unique among this plugin's pages. */
  readonly id: string
  /** Its name in the sidebar and the page's title. */
  readonly label: string
  /** One sentence on what the page is for: its link's hover explanation. */
  readonly description: string
  /**
   * The sidebar group it sits under: "models", "tools", "chatting", "cards", "plugins",
   * "account" or "admin". None, or one this user doesn't see, puts it under Plugins.
   */
  readonly group?: string
  /** Its place within the group; built-in pages use 10–100. Defaults to after them. */
  readonly order?: number
  readonly component: ComponentType<SettingsSectionContext>
}
export interface ClientRegistry<A> {
  readonly register: (entry: A) => () => void
  readonly disable: (id: string) => () => void
  readonly list: () => ReadonlyArray<{ readonly id: string }>
}
export interface ClientHost {
  readonly api: 1
  readonly id: string
  readonly registries: {
    readonly composerControls?: ClientRegistry<ComposerEntry>
    readonly chatPanels?: ClientRegistry<PanelEntry>
    readonly routes?: ClientRegistry<RouteEntry>
    readonly appBanners?: ClientRegistry<BannerEntry>
    readonly noticeChannels?: ClientRegistry<NoticeChannelEntry>
    readonly settingsSections?: ClientRegistry<SettingsSectionEntry>
    readonly settingsPages?: ClientRegistry<SettingsPageEntry>
    readonly timelineTransforms?: DisplayRegistryV1<TimelineTransformV1>
    readonly displayTransforms?: DisplayRegistryV1<DisplayTransformV1>
    readonly displayScriptLists?: DisplayRegistryV1<DisplayScriptListV1>
  }
  /** Owns cleanup such as subscriptions. Runs even when activation fails or times out. */
  readonly onDispose: (dispose: () => void) => void
}
export declare const Switch: ComponentType<{
  readonly checked: boolean
  readonly onCheckedChange: (checked: boolean) => void
  readonly children: ReactNode
  readonly about?: ReactNode
  readonly hint?: string
}>
export declare const Alert: ComponentType<{ readonly children: ReactNode }>
export type Activate = (host: ClientHost) => void | Promise<void>

interface ButtonProps extends Omit<ComponentProps<"button">, "title"> {
  readonly hint: string
  readonly variant?: "primary" | "secondary" | "ghost" | "danger"
}
interface FieldProps {
  readonly label: ReactNode
  /** Standing guidance or state under the control. */
  readonly description?: ReactNode
  /** Shown under the control, and marks it invalid. */
  readonly error?: string | null
  readonly children: ReactNode
}
interface InputProps extends Omit<ComponentProps<"input">, "size"> {
  /** Opt in only when a single-line value needs the card's whole width. */
  readonly fullWidth?: boolean
}
interface SelectItem<Value> {
  readonly value: Value
  readonly label: string
  /** What choosing it means, shown beside the highlighted option. */
  readonly description?: string
  readonly disabled?: boolean
}
interface SelectProps<Value> {
  readonly items: ReadonlyArray<SelectItem<Value>>
  readonly value: Value | null
  readonly onValueChange: (value: Value) => void
  readonly placeholder?: string
  readonly disabled?: boolean
  /** Its name when no ui.Field labels it. */
  readonly ariaLabel?: string
}
/** Components are supplied by /plugin-host.mjs, sharing the application's UI and React. */
export declare const ui: {
  readonly Button: ComponentType<ButtonProps>
  readonly IconButton: ComponentType<ButtonProps>
  /** A row of buttons that wraps on narrow screens. */
  readonly Actions: ComponentType<{ readonly children: ReactNode }>
  /** A labelled control: put one ui.Input or ui.Select inside. */
  readonly Field: ComponentType<FieldProps>
  readonly Input: ComponentType<InputProps>
  readonly Select: <Value>(props: SelectProps<Value>) => ReactNode
}
export declare const rpc: {
  readonly useAction: () => {
    readonly pending: boolean
    readonly error: { readonly message: string } | null
    readonly run: (tag: string, payload: unknown) => Promise<{ readonly ok: boolean; readonly value?: unknown }>
  }
}
