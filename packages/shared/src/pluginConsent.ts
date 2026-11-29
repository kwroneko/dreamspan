// Shared with the future authoring consent workflow. Descriptions are information, not confinement.
import type { PluginManifest } from "./plugins.ts"
import { builtinReplacement } from "./builtinParts.ts"

const surfaces: Readonly<Record<string, string>> = {
  "client:composerControls": "Adds controls beside your message.",
  "client:chatPanels": "Adds panels beside your chats.",
  "client:routes": "Adds pages to the app. Reload to use changed pages.",
  "client:appBanners": "Adds notices across the app.",
  "client:settingsSections": "Shows its own settings on its page in Plugins.",
  "client:settingsPages": "Adds pages to Settings.",
  "client:timelineTransforms":
    "Changes the displayed message rows and summary dividers. Model requests stay as written.",
  "client:displayTransforms":
    "Changes how message text looks, including streaming replies. Stored text and model requests stay as written.",
  "client:displayScriptLists":
    "Changes which approved regex scripts run on displayed text. Stored text and model requests stay as written.",
  "client:noticeChannels": "Changes optional reply sounds and alerts.",
  "server:notes": "Reads visible notes and switches only notes the assistant may change.",
  "server:history": "Reads only earlier messages and summaries visible to the current character.",
  "server:presence": "Reads the current cast and marks characters present or away.",
  "server:rolloutTools": "Adds or changes tools the assistant can use.",
  "server:operationTools": "Changes which app actions the assistant can use.",
  "server:workshopCapabilities": "Changes the kinds of work available in workshops.",
  "server:orchestrationModes": "Changes how replies are planned.",
  "server:replyStrategies": "Changes how replies are written.",
  "server:replyParsers": "Changes how model replies are read.",
  "server:liveRewrites": "Changes replies as they arrive.",
  "server:subagentTypes": "Adds kinds of subagents the assistant can start.",
  "server:chatKinds": "Adds or changes kinds of chat.",
  "server:commands": "Adds or changes app actions.",
  "server:providerKinds": "Changes how the app connects to model providers.",
  "server:requestTransforms": "Changes requests sent to model providers.",
  "server:responseObservers": "Reads responses from model providers.",
  "server:costFormulas": "Changes how model costs are calculated.",
  "server:decisionPoints": "Changes when the assistant asks for a decision.",
  "server:storage": "Stores its own data on the server.",
  "worker:storage": "Stores its own data on the server.",
  "worker:stateKeys": "Adds saved settings to chats.",
  "worker:storageKinds": "Adds kinds of saved app data.",
  "worker:settingsRegistry": "Adds app settings.",
  "worker:stages": "Changes how context is prepared for the model.",
  "worker:macros": "Adds values that prompts can include.",
  "worker:projections": "Changes the roles of messages sent to the model.",
  "worker:transforms": "Changes context before it is sent.",
  "worker:leafPlanners": "Changes how older messages are selected for summaries.",
  "worker:maintenancePlanners": "Changes how summaries are maintained."
}
export const hasServerCode = (manifest: PluginManifest) =>
  Boolean(manifest.server || manifest.worker || manifest.overrides.length)
export const pluginSurfaces = (manifest: PluginManifest) => [
  ...new Set(manifest.surfaces.map((surface) => surfaces[surface] ?? "Changes an additional part of the app."))
]
export const pluginConsent = (manifest: PluginManifest, scope: "instance" | "user") => [
  hasServerCode(manifest)
    ? "Runs on the server with full access, including stored keys and every user's chats."
    : "Runs only in your browser. It can do anything you can do in the app.",
  ...pluginSurfaces(manifest),
  ...(manifest.settings?.length
    ? [scope === "user" ? "Saves its own settings in your account." : "Saves its own settings for each account."]
    : []),
  ...new Set(
    manifest.replaces.map((part) => {
      const known = builtinReplacement(part)
      return known ? `Replaces ${known.label}.` : "Replaces an unsupported part of the app."
    })
  ),
  ...(manifest.replaces.some((part) => /^(rolloutTools|macros):/.test(part)) ? ["Changes what the model sees."] : []),
  ...(manifest.surfaces.includes("worker:macros")
    ? ["Copied macros can reduce prompt cache reuse. Their text is treated as changing on every reply."]
    : []),
  ...(hasServerCode(manifest) ? ["Can send data to other sites."] : []),
  ...(scope === "instance" ? ["Applies to every user of this app."] : [])
]

/** A previously enabled version still asks again when it would add declared access. */
export const pluginAccessGrows = (before: PluginManifest | null | undefined, after: PluginManifest) =>
  !before ||
  (hasServerCode(after) && !hasServerCode(before)) ||
  (after.network && !before.network) ||
  after.surfaces.some((value) => !before.surfaces.includes(value)) ||
  Boolean(after.settings?.length && !before.settings?.length) ||
  after.overrides.some((value) => !before.overrides.includes(value)) ||
  after.replaces.some((value) => !before.replaces.includes(value))
