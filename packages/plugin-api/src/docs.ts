/** Supported, typed adapters only. Examples are compiled and exercised by the host/browser suites. */
export const pluginDocumentation = [
  {
    topic: "displayTransforms",
    side: "client",
    types: ["ClientHost", "ClientRegistry"],
    description:
      "Browser-only DisplayTransformV1 (read displayRules for fields). Text stages run in order on streaming and finished text. A worker enforces 50 ms per call; a throw, invalid output or timeout restores the original for that call and turns this plugin off in the tab. Output goes through the existing sanitiser and content sandbox. Model requests, stored text, editing and copying stay unchanged. Display plugins use only display surfaces; import pure helpers from @dreamspan/plugin-api/display, client only for types.",
    example: `import type {Activate} from "@dreamspan/plugin-api/client"
export const activate:Activate=host=>{ host.registries.displayTransforms!.register({api:1,id:"example.display",order:90,transform:input=>({text:input.text+" (display only)",issues:[]})}) }`
  },
  {
    topic: "displayScriptLists",
    side: "client",
    types: ["ClientHost", "ClientRegistry"],
    description:
      "Browser-only DisplayScriptListV1 (read displayRules for fields). Lists receive only global and approved preset/card scripts. Lists run by order before text transforms; scope, placement, display-only and depth checks remain in the regex runner. Same worker, deadline and restoration as displayTransforms.",
    example: `import type {Activate} from "@dreamspan/plugin-api/client"
export const activate:Activate=host=>{ host.registries.displayScriptLists!.register({api:1,id:"example.scripts",order:90,scripts:input=>input.character}) }`
  },
  {
    topic: "timelineTransforms",
    side: "client",
    types: ["ClientHost", "ClientRegistry"],
    description:
      "Browser-only TimelineTransformV1 (read displayRules for fields). Receives plain row, summary-range, thread and divider data. Returns rows using host-owned bodies or literal text; never React, sessions or model-request services. Host keeps paging, scrolling and link anchoring. Original rows show while waiting. Same 50 ms deadline and restoration as text rules, at most 2000 rows. Display plugins cannot mix page controls or server code.",
    example: `import type {Activate} from "@dreamspan/plugin-api/client"
export const activate:Activate=host=>{ host.registries.timelineTransforms!.register({api:1,id:"example.rows",order:90,transform:input=>[...input.rows,{key:"example-notice",estimate:40,from:Infinity,to:-1,body:{kind:"text",text:"A display-only notice"}}]}) }`
  },
  {
    topic: "displayRules",
    side: "client",
    types: [],
    surfaces: ["client:displayTransforms"],
    description:
      "The versioned text, script-list and timeline field contracts. Import their types and pure helpers from @dreamspan/plugin-api/display. These callbacks run in a browser worker; no session, credentials or RPC is supplied. Full-trust browser consent still applies.",
    example: `import type {Activate} from "@dreamspan/plugin-api/client"
import {expandForDisplay} from "@dreamspan/plugin-api/display"
export const activate:Activate=host=>{host.registries.displayTransforms!.register({api:1,id:"example.names",order:10,transform:input=>({text:expandForDisplay(input.text,input.version.macroMode,input.names,input.card,input.version.frozenMacros??{}).text,issues:[]})})}`
  },
  {
    topic: "composerControls",
    side: "client",
    types: ["DraftControl", "ComposerContext", "ComposerEntry", "ClientRegistry", "ClientHost", "ButtonProps"],
    description:
      "client:composerControls. tools places controls beside the composer's tools; banner and strip are also available. Use draft.append(text). Full-trust page code runs as the signed-in user.",
    example: `import { ui, type Activate } from "@dreamspan/plugin-api/client"
export const activate: Activate = host => {
  host.registries.composerControls!.register({ id: "dice-roller.roll", order: 60, placement: "tools",
    component: ({ draft }) => <ui.IconButton hint="Rolls a d20 and adds the result to your message" onClick={() => draft.append("🎲 " + (1 + Math.floor(Math.random() * 20)))}>🎲</ui.IconButton> })
}`
  },
  {
    topic: "chatPanels",
    side: "client",
    types: ["PanelContext", "PanelEntry", "ClientRegistry"],
    description: "client:chatPanels. A saved chat's panel; active, chatId and nullable forkId are supplied.",
    example: `import { type Activate } from "@dreamspan/plugin-api/client"
export const activate: Activate = host => { host.registries.chatPanels!.register({ id: "example.panel", label: "Example", description: "Shows a small example panel.", order: 80, component: ({ active }) => active ? <p>Example</p> : null }) }`
  },
  {
    topic: "routes",
    side: "client",
    types: ["RouteEntry", "ClientRegistry"],
    description: "client:routes. Pages below /extensions/. Changed pages need a reload; layouts cannot be replaced.",
    example: `import { type Activate } from "@dreamspan/plugin-api/client"
export const activate: Activate = host => { host.registries.routes!.register({ id: "example.page", path: "/extensions/example", component: () => <p>Example</p> }) }`
  },
  {
    topic: "appBanners",
    side: "client",
    types: ["BannerEntry", "ClientRegistry"],
    description:
      "client:appBanners. A notice in the existing app banner slot. Recovery contributions cannot be replaced.",
    example: `import { type Activate } from "@dreamspan/plugin-api/client"
export const activate: Activate = host => { host.registries.appBanners!.register({ id: "example.banner", order: 80, component: () => <p>Example notice</p> }) }`
  },
  {
    topic: "settingsSections",
    side: "client",
    types: ["SettingsSectionEntry", "SettingsSectionContext", "PluginSettingsV1", "PluginSettingV1", "SettingWriteV1"],
    // Added to the recipe's manifest by its check (pluginApiDocs.test.ts).
    settings: [{ key: "greeting", label: "Greeting", type: "string", maxLength: 200, default: "Hello" }],
    description:
      'client:settingsSections. One "Settings" card on this plugin\'s own page in Settings → Plugins, above its management details; register it with id host.id. settings lists, reads and writes only this plugin\'s own keys. Any plugin, private ones included, declares saved settings in dreamspan-plugin.json, without server code: "settings": [{ "key": "greeting", "label": "Greeting", "type": "string", "maxLength": 200, "default": "Hello" }]. Types: "boolean"; "number" with optional "min", "max" and "integer"; "string" with a required "maxLength" (at most 65536); "choice" with "options" (1 to 50 strings). Keys are short names without "/" (letters, digits, "_", "." and "-", starting with a lowercase letter), at most 32 per plugin; the default must be an accepted value. Each account has its own value, which reads as the default (revision 0) until saved; the declared type validates every save. Turning the plugin off keeps the values; deleting its data removes them. An instance plugin\'s worker code may also register keys through worker:settingsRegistry as "<plugin id>/name", user or app scope (only admins change app keys), validated by their schema. set() saves against the revision last read; reason "changed" means another tab saved first and the values were read again. page optionally links one of this plugin\'s own client:routes paths. Hidden while the plugin is off or failed to start in this tab; a render failure hides only this card. Children stack with the card\'s spacing; use ui.Field, ui.Input, ui.Select, Switch, ui.Actions and ui.Button.',
    example: `import { ui, useState, type Activate, type SettingsSectionContext } from "@dreamspan/plugin-api/client"
function Greeting({ settings }: SettingsSectionContext) {
  const saved = settings.get("greeting")
  const [text, setText] = useState<string | null>(null)
  const value = text ?? (typeof saved?.value === "string" ? saved.value : "")
  return <>
    <ui.Field label={saved?.label ?? "Greeting"}><ui.Input value={value} disabled={!saved?.writable} onChange={(event) => setText(event.currentTarget.value)} /></ui.Field>
    <ui.Actions><ui.Button hint="Saves the greeting for your account" disabled={!saved || settings.pending} onClick={async () => { if ((await settings.set("greeting", value)).ok) setText(null) }}>Save</ui.Button></ui.Actions>
  </>
}
export const activate: Activate = host => { host.registries.settingsSections!.register({ id: host.id, component: Greeting }) }`
  },
  {
    topic: "settingsPages",
    side: "client",
    types: ["SettingsPageEntry", "SettingsSectionContext", "PluginSettingsV1", "PluginSettingV1", "SettingWriteV1"],
    description:
      'client:settingsPages. Pages of this plugin\'s own in the Settings sidebar, each at /settings/<plugin id>~<page id>, so its URL can be linked and reloaded. label is its sidebar name and page title; description is the link\'s hover explanation. group names a sidebar group ("models", "tools", "chatting", "cards", "plugins", "account" or "admin"); none, or one this user doesn\'t see, puts it under Plugins. order places it in the group (built-in pages use 10–100; default after them). The component receives the same settings as client:settingsSections and renders inside the page\'s card under its title; its children stack with the card\'s spacing. Pages can\'t replace or hide built-in or other plugins\' pages, and an id another loaded plugin with the same id already uses is refused. Turned off, failed to start or broken, its pages leave the sidebar and their URLs show the not-found page. Pages appear and go without a reload.',
    example: `import { Switch, type Activate, type SettingsSectionContext } from "@dreamspan/plugin-api/client"
function Forecast({ settings }: SettingsSectionContext) {
  const metric = settings.get("example/metric")
  return <Switch checked={metric?.value !== false} onCheckedChange={(next) => void settings.set("example/metric", next)}>Metric units</Switch>
}
export const activate: Activate = host => {
  host.registries.settingsPages!.register({ id: "forecast", label: "Forecast", description: "Where the forecast comes from and its units.", group: "chatting", component: Forecast })
}`
  },
  {
    topic: "noticeChannels",
    side: "client",
    types: ["NoticeChannelEntry", "ClientRegistry"],
    description:
      "client:noticeChannels. Optional completion sounds and settings. Callbacks receive no account data. A failing replacement is off in this tab and the original returns. Use plugin_copy_builtin to start from the shipped sound.",
    example: `import {type Activate} from "@dreamspan/plugin-api/client"
export const activate: Activate = host => {host.registries.noticeChannels!.register({id:"example.alert",component:()=> <p>Example alert</p>,activate:()=>{},receive:()=>{}})}`
  },
  {
    topic: "presence",
    side: "server",
    types: ["PresenceArgs", "PresenceContext", "PresenceTool"],
    surfaces: ["server:rolloutTools", "server:presence"],
    replaces: ["rolloutTools:set_presence"],
    description:
      "server:rolloutTools plus server:presence, replaces rolloutTools:set_presence. Only this tool receives causal cast data and a validated presence write, preserving receipts and narrator rules. Other tools receive data-only context. Read the shipped copy before editing it. Full server trust still applies.",
    example: `import {Effect,type PresenceTool,type Activate} from "@dreamspan/plugin-api/server"
const tool:PresenceTool={id:"set_presence",label:"Presence",description:"Marks presence",effect:"chat_state",parameters:{type:"object",properties:{}},summarize:()=>"Presence",execute:context=>Effect.map(context.cast,cards=>({text:cards.map(c=>c.name).join(", ")}))}
export const activate:Activate=host=>host.registries.rolloutTools!.register(tool)`
  },
  {
    topic: "rolloutTools",
    side: "server",
    types: ["PluginToolContext", "PluginTool", "StoryToolV1", "HistoryContextV1", "NotesContextV1", "NoteToolV1"],
    description:
      "server:rolloutTools. StoryToolV1 uses server:history for causal viewer-filtered messages/summaries; NoteToolV1 uses server:notes for speaker-filtered notes and validated switches. The host retains the original effect/capability/approval/snapshot and receipt/Undo rules. Other tools use data-only call context, no database/service/credential handles. Tools with outside effects need a registered capability. Server code has full access, including stored keys and network; handles are not containment.",
    example: `import { Effect, type Activate } from "@dreamspan/plugin-api/server"
export const activate: Activate = host => host.registries.rolloutTools!.register({ id: "example_read", label: "Read example", description: "Returns a constant example.", effect: "read", parameters: { type: "object", properties: {}, additionalProperties: false }, execute: () => Effect.succeed({ text: "Example" }) })`
  },
  {
    topic: "storyTools",
    side: "server",
    types: ["StoryToolV1", "HistoryContextV1"],
    surfaces: ["server:rolloutTools", "server:history"],
    replaces: ["rolloutTools:read_messages"],
    description:
      "Editable history policy. Host snapshots preserve private addresses across Resume. Reads cannot choose a branch or viewer; results cannot invent effects or receipts. Read-only tools need no Undo; state tools retain branch-local version effects. Ask-first and capabilities are fixed by the host.",
    example: `import {Effect,type StoryToolV1,type Activate} from "@dreamspan/plugin-api/server"
const tool:StoryToolV1={id:"read_messages",label:"Read earlier messages",description:"Reads known earlier messages",effect:"read",parameters:{type:"object",properties:{}},execute:context=>Effect.map(context.messages,rows=>({text:rows.map(r=>r.content).join("\\n")}))}
export const activate:Activate=host=>host.registries.rolloutTools!.register(tool)`
  },
  {
    topic: "stateKeys",
    side: "worker",
    types: ["WorkerHost"],
    description:
      "worker:stateKeys. Namespaced Effect Schema keys; branch or chat scope. Replacing a built-in requires replaces. WorkerHost passes the actual worker registry.",
    example: `import { Schema, type Activate } from "@dreamspan/plugin-api/worker"
export const activate: Activate = host => host.registries.stateKeys!.register({ id: "example/flag", value: Schema.Boolean, ids: { ids: {} }, scope: "branch" })`
  },
  {
    topic: "macros",
    side: "worker",
    types: ["WorkerHost", "MacroContractV1", "MacroCall", "MacroContext"],
    description:
      "worker:macros. MacroContractV1 (the v1 MacroSpec) provides causal data (see macroContext for field types), resolve/expandTemplate, metadata lookup, budgeted work, variable overlays, once and injected random. volatile:true freezes draws; clock freezes time; pick uses chat/text/offset. All copied macros conservatively mark their segment as changing, reducing prompt cache reuse even without declared volatility. Text (including frozen draws) is capped at 262,144 characters; accepts returns boolean and work/charge must be finite and nonnegative. Invalid results, a throw or the 100ms synchronous deadline fail that assembly and suspend the plugin; later assemblies use the original, including a reply after a failed preflight. Retained calls refuse after Turn off. No settings, credentials or other-branch queries are supplied. Approved server code still has ambient process/file/network access; this contract and its deadline are not a sandbox.",
    example: `import { registerMacro, type Activate } from "@dreamspan/plugin-api/worker"
export const activate: Activate = host => registerMacro(host.registries.macros!, { kind: "value", name: "example", args: [{name:"text"}], handler: call => call.resolve(call.args[0]!).toUpperCase() })`
  },
  {
    topic: "macroContext",
    side: "worker",
    types: ["MacroContext", "CardFields", "ChatMessage"],
    surfaces: ["worker:macros"],
    description:
      "MacroContractV1 context fields. Read alongside macros for resolver, variables, work and freezing. Messages precede the expansion on the current visible path. No branch selector, settings, own-turn-note lookup or credentials are supplied. Variable methods affect only the current expansion overlay.",
    example: `import {registerMacro,type Activate} from "@dreamspan/plugin-api/worker"
export const activate:Activate=host=>registerMacro(host.registries.macros!,{kind:"value",name:"example",handler:call=>call.context.names.char})`
  },
  {
    topic: "storage",
    side: "common",
    types: ["PrivateStorage"],
    description:
      "server:storage or worker:storage. Per-plugin/account private JSON, revision-checked; values at most 512 KiB, 1,000 keys/8 MiB per namespace. Disabling keeps data.",
    example: `import { Effect, type Activate } from "@dreamspan/plugin-api/server"
export const activate: Activate = host => Effect.gen(function* () { const prior = yield* host.storage!.get("example"); yield* host.storage!.set("example", { count: 1 }, prior?.revision ?? 0) })`
  }
] as const
