import * as plugins from "./plugins/index.tsx"
import * as costs from "./costs.tsx"
import * as modelBehaviour from "./modelBehaviour.tsx"
import * as clientVersion from "./clientVersion.tsx"
import * as snippets from "./snippets/index.tsx"
// The core features, each registering its routes and slot entries the way a plugin will.
import * as gallery from "./gallery/index.tsx"
import * as cardRename from "./cardRename/index.tsx"
import * as cardForks from "./cardForks/index.tsx"
import * as forkMerge from "./forkMerge/index.tsx"
import * as cardSources from "./cardSources/index.tsx"
import * as cardExport from "./cardExport/index.tsx"
import * as cardImport from "./cardImport/index.tsx"
import * as accounts from "./accounts.tsx"
import * as autoRun from "./autoRun/index.tsx"
import * as bin from "./bin/index.ts"
import * as characters from "./characters/index.ts"
import * as chat from "./chat/index.tsx"
import * as insertMessage from "./chat/insertMessage/index.tsx"
import * as moveMessage from "./chat/moveMessage.tsx"
import * as connections from "./connections/index.ts"
import * as mcp from "./mcp/index.ts"
import * as decisions from "./decisions/index.tsx"
import * as imageModels from "./imageModels/index.tsx"
import * as credentials from "./credentials.tsx"
import * as editor from "./editor/index.tsx"
import * as firstRun from "./firstRun/index.tsx"
import * as library from "./library/index.ts"
import * as login from "./login.tsx"
import * as network from "./network.tsx"
import * as ownTurnNotes from "./ownTurnNotes/index.tsx"
import * as noteOverrides from "./noteOverrides/index.tsx"
import * as pickers from "./pickers/index.tsx"
import * as regex from "./regex/index.tsx"
import * as savedMedia from "./savedMedia/index.tsx"
import * as notices from "./notices.tsx"
import * as completionSound from "./completionSoundFeature.tsx"
import * as settings from "./settings/index.tsx"
import * as shell from "./shell.tsx"
import * as status from "./status.tsx"
import * as updates from "./updates/index.tsx"
import * as workbench from "./workbench/index.tsx"
import * as threads from "./threads/index.tsx"
import * as workshop from "./workshop/index.tsx"
import * as assistantTools from "./assistantTools/index.tsx"
import * as files from "./files/index.tsx"
import * as functions from "./functions/register.ts"

export const registerFeatures = () => {
  cardForks.register()
  forkMerge.register()
  cardRename.register()
  gallery.register()
  cardSources.register()
  cardExport.register()
  cardImport.register()
  shell.register()
  workbench.register()
  clientVersion.register()
  settings.register()
  plugins.register()
  login.register()
  characters.register()
  status.register()
  updates.register()
  library.register()
  editor.register()
  chat.register()
  assistantTools.register()
  workshop.register()
  files.register()
  functions.register()
  noteOverrides.register()
  ownTurnNotes.register()
  pickers.register()
  insertMessage.register()
  moveMessage.register()
  threads.register()
  autoRun.register()

  snippets.register()
  bin.register()
  connections.register()
  mcp.register()
  decisions.register()
  imageModels.register()
  firstRun.register()
  costs.register()
  modelBehaviour.register()
  credentials.register()
  network.register()
  regex.register()
  savedMedia.register()
  accounts.register()
  notices.register()
  completionSound.register()
}
