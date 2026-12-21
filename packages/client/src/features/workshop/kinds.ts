// The workshop's look (spec/WORKSHOP.md §2.1, §2.5): what tells a workshop from a story wherever it
// shows. Its behaviour is the shared `workshop` profile (`@dreamspan/shared/chatKinds.ts`).
import type { ChatKindLook } from "../chat/kindLooks.ts"
import { FILES_TAB, FOLDER_CHIP } from "../files/ids.ts"
import { LIBRARY_ATTACH } from "../chat/libraryAttachments.tsx"

const WORKSHOP_KIND = "workshop"
export const CAPABILITY_CHIP = "workshop.capabilities"
export const TASK_CHIP = "workshop.tasks"

export const workshopLook: ChatKindLook = {
  id: WORKSHOP_KIND,
  badge: { label: "Workshop", hint: "A workshop: the assistant works on your app, not in a story." },
  accent: "--accent-workshop",
  hides: [
    // Who replies next: the assistant always does (§2.5).
    "composer.next",
    // Workshop capabilities replace story tools and their write permissions.
    // The assistant always replies, so the reply order and next pick are hidden too.
    "workflow",
    "settings.tools",
    "settings.agent-permissions",
    "settings.who-replies",
    // A workshop's cast is its assistant, so there is no cast to start a story chat with.
    "chat.new-with-cast"
  ],
  // The capability and task list chips, the Changes tab and the step rows’ Undo and Open (§2.5, §3.6), and the
  // Files tab and the working-folder chip (spec/FILES-AND-ENVIRONMENT.md §8.1, §2.2),
  // and cards, lorebooks and presets attached to a message (spec/WORKSHOP-CARDS.md §4).
  shows: [CAPABILITY_CHIP, "workshop.changes", FILES_TAB, FOLDER_CHIP, TASK_CHIP, LIBRARY_ATTACH]
}
