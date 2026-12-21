# Note audiences in story workflows

**Status** — Built 2026-12-21; **obsolete as an implementation requirement**: what is built is in ARCHITECTURE §12 ("Who receives a note") and §15 ("Note audiences"), which also say what is left for the persistent-agent work. Kept as the design record. Supplements [Notes in the design record](DESIGN.md#41-card-modules-and-character-notes), [Notes that replace prompts](NOTE-OVERRIDES.md), [Workflows](WORKFLOWS.md) and [Persistent agents](PERSISTENT-AGENTS.md). [ARCHITECTURE.md](../ARCHITECTURE.md) describes the current implementation.

**[D] Decided** marks the behaviour the owner stated or confirmed on 2026-12-21. **[P] Proposed** marks implementation details and edge cases. A heading's status applies until the next marked heading.

## 1. One note, several recipients [D]

Most notes describe the story. They belong to **All agents** by default. Some notes direct particular work. A user can give a continuity checklist to Researcher alone or share a pacing instruction between Writer and Director. Changing who gets a note keeps its text, identity, placement, links and revision history intact. No copying, rewriting or moving text between editors.

An audience is either **All agents**, including future agents, or **Selected agents**, an explicit nonempty set. The on/off switch remains separate. Switching a note off and back on preserves its recipients.

Every story workflow stage is eligible, including Writer, per-turn stages, persistent stages and background agents. Two stages can use the same model, preset and tool slots and receive different notes. The speaking character and the agent doing the work are independent choices.

Audience belongs to this note's use on this chat branch. It applies to chat notes, card notes including persona notes, and slots linked to shared library text. Assigning a card note or linked note here does not change the library, any other use of the text or another chat.

## 2. The Notes panel [D]

Reuse the tab treatment of Model and Prompt preset. Start on **All**. The first tab is the complete list. **All agents** on a note is a delivery rule.

| Tab | Notes listed | Initial audience for Add note or Link shared note |
|---|---|---|
| All | Every note, including notes with a limited audience | All agents |
| Writer | All agents plus every selection containing Writer | Writer only |
| Researcher | All agents plus every selection containing Researcher | Researcher only |
| Director | All agents plus every selection containing Director | Director only |

The agent tabs filter by audience. Preserve disabled notes and notes whose conditions are currently false so the user can still find and edit them. Preserve the existing chat and card sections, ordering, and spoiler protection on DM notes. Selecting a tab only changes the view. Editing a shared note from an agent tab still edits the one note for all its recipients.

Show the current audience in the collapsed header. Open **Who receives this note?** from there or in the note settings. Offer **All agents**, a checkbox for each agent and **Only** beside each name for a one-click reassignment. Changes take effect immediately. The user can restore All agents in one action.

**Keep the note under the user's hand.** In All, changing recipients never removes or reorders the note. In an agent tab, removing the current agent keeps the open editor in place until the user collapses it. Show “Removed from Researcher. Stays here until collapsed.” with **Undo**. The change already applies to the next request. The temporary row is only an editing convenience.

Hide the extra controls in ordinary single-agent chats unless an existing restriction needs attention.

### Example [P]

1. In All, open *Station floor plan* and choose **Only** beside Researcher. The row stays put and its audience now reads **Researcher**.
2. Switch to Researcher. The floor plan is there alongside the story notes for everyone. Add Director to the selection. Both agents see the same floor plan, and Writer still does not.
3. Clear Researcher. The row stays open with the removal message. Undo restores Researcher and Director. If the user collapses instead, the floor plan remains in All and Director.
4. Add a new Illustrator stage. It receives ordinary All agents notes automatically. The floor plan stays with the selected agents.

### Editor details [P]

- Open the block before changing recipients from a collapsed header. Unchecking one agent from All agents starts an explicit list of the remaining agents. Disable clearing the last recipient and point to the existing off switch. Selecting every current agent individually keeps that exact set. Distinguish it from All agents, even in a narrow header.
- Keep the same editor instance, draft, caret, expansion and scroll position across audience writes and list refreshes. Closing the picker alone leaves the editor open. Re-adding the current agent clears the removal message. Leaving the tab ends the temporary exception. Returning uses the actual filter. Keep ordinary draft and leave protections.
- Undo restores the previous audience alone. Failed writes keep the editor and text in place, restore the confirmed audience and show the error. A stale Undo cannot overwrite a change from another pane. Keep keyboard focus predictable when a collapsed row leaves the list.
- Show the same control in the large editor opened in a chat. Keep the library editor independent of chat routing. Label the activation switch as applying to the whole note across its audience. Keep HUD display, DM disclosure, exportability and working-context pins independent of this filter.
- Use the existing compact, horizontally scrollable tab style with keyboard access. Keep Add and Link reachable in empty sections. Give a filtered empty list a route back to All. Keep the selected tab local to its pane and independent of the Summaries, Model and Prompt preset tabs.

## 3. How a note reaches an agent [D]

Apply the audience before the note can affect an agent's prompt or tools. Existing activation, ownership, speaker, presence, placement, preset and visibility rules still apply. Selecting an agent cannot make a note due on an ineligible turn or grant permission to edit it.

For example, a card's own-turn note for Researcher applies only when that card speaks **and** Researcher is assembling context. Writer cannot obtain it by asking the note tools for its title. A different note for All agents can still have a speaker condition.

Removing an agent changes future context assembly and tool access. Preserve historical requests and previously recorded work. A routing change cannot erase what an agent already read or what someone wrote into the story.

### Server behaviour [P]

Today the [notes stage](../packages/server/src/assembler/stages.ts) reads the branch's active notes and evaluates turn conditions without an agent audience. [Note tools](../packages/server/src/agent/tools/notes.ts) have their own read path. Apply one shared audience predicate to both, using the executing stage's identity supplied by the server.

| Consumer | Required behaviour |
|---|---|
| Prompt assembly and previews | Filter before macros, replacements, lore scanning, placement, token fitting and cache decisions. Apply to secondary reads such as historical card macro resolution. An excluded note cannot supply a title, placeholder, empty piece, lore trigger or replacement conflict. |
| Ordinary replacements | Resolve replacements among eligible notes for that agent. If excluded, apply the normal target and override rules. Keep the existing authoring rule of one note per replacement target. |
| Note tools and plugin note access | Filter before listing, title matching, duplicate-name diagnostics, reads, switches and edits, including direct IDs and indirect card-field changes. An excluded target behaves like an unavailable target. Check again at mutation time. Existing edit permissions, linked-text restrictions and tool grants remain in force. |
| Inspector and editor feedback | Show the user which stage a preview represents. Distinguish excluded by audience, off, condition unmet and missing preset position. Keep excluded material out of model-facing diagnostics. |
| Summaries and replay | Resolve the agent and branch for each summary, retry, native compaction and replay. Respect the existing include-notes setting. A summary request for common story use cannot incorporate an agent-restricted note. |

Use the same identity through [blocking execution](../packages/server/src/chat/ContextGenerator.ts), [background execution](../packages/server/src/chat/SidecarRunner.ts), manual reruns and resume. Resolve the ordinary single-stage Writer explicitly. A missing stage identity must never grant access to restricted notes. A delegated helper cannot widen its caller's access. Keep the user's own library and Workshop editing rights unchanged.

### Moved passages and indirect disclosure [P]

Moving a passage to an own-turn note leaves the original card field intact. A companion replacement supplies the remainder. Removing that replacement for an excluded agent could disclose the entire original field.

Keep the protective replacement for an active move group wherever required to hide the original passage, including summaries that omit notes. Route the extracted passages by audience and existing own-turn rules. Explain the companion's role in the editor and prevent an audience edit from undoing the protection. Preserve the existing card-scoped group switch. Test repeated moves from one field and verify the original cannot return through field macros, lore scanning or card tools.

### Persistent history and summary reuse [P]

- Apply the new selection to subsequent assemblies. Do not inject a new note into historical turns or rewrite frozen requests. If a change occurs during a run, distinguish the request already sent from later tool access and newly assembled requests.
- Recompute affected previews, history checkpoints, cache estimates and thinking validity using the effective prompt. Preserve unaffected stages' prefixes. Recheck stored note reminders and any reused prompt prefix so an obsolete audience cannot reinsert the note.
- Follow the [shared LCM rules](PERSISTENT-AGENTS.md#reuse-and-divergence-p). Record enough provenance to tell which notes influenced summary input, including through replacements and macros. Reuse shared coverage when the inputs and visibility still agree. Never share an agent-specific summary with a stage excluded from material that informed it. Check condensations, native artifacts and conversions as well as leaves. Keep valid unaffected coverage.
- Distinguish historical facts already present in delivered messages, tool results and explicit handoffs from a fresh read of a note. Audience controls future note delivery and access. It cannot guarantee that recipients will never repeat information.

## 4. Branch state and workflow changes [P]

- Add a typed branch event alongside [note activation and binding](../packages/shared/src/state.ts), keyed by the local note entity. Store All agents or the selected stable workflow-stage identities. An absent event means All agents for existing notes. Validate ownership and the submitted selection server-side. Reuse the chat's display position, state history, fork and swipe semantics.
- Share the identity rules in [Persistent agents](PERSISTENT-AGENTS.md#identity-visibility-and-lineage-p) with per-turn stages. Renaming, reordering, changing models or toggling persistence keeps the assignment. A different workflow or a reused stage name cannot acquire it by accident.
- Preserve missing or disabled recipients. Show unresolved assignments in All with a way to reassign them, even if only one agent remains. If no selected agent is present, deliver to none. Switching workflows and back restores valid matches. Never silently broaden the audience.
- When a fork copies a note to a new entity, remap its assignment alongside the existing [fork note handling](../packages/server/src/db/forkNotes.ts). Preserve restrictions through relinking, undo, restoration and [chat merges](../packages/server/src/db/mergeNotes.ts). Flag unmapped recipients for review. Keep chat-specific identities out of portable card and shared-note documents.
- Extend [chat note reads and creation](../packages/client/src/features/chat/ChatNotes.tsx) and [note blocks](../packages/client/src/features/editor/NoteList.tsx). Create or link with the initial audience and activation together so no observer sees a restricted note briefly enabled for everyone. An agent-created story note follows the ordinary All agents default. Audience changes are user controls. An agent's edit permission does not grant reassignment rights.
- Use the existing database workers and typed [operations](../packages/server/src/db/ops.ts). Commit each state change in one synchronous transaction. Refresh open panes without resetting their filters or drafts. No audience edit requires a model call or a content revision.

## 5. Acceptance checks [P]

Use synthetic fixtures and targeted tests. Check actual assembled requests and tool results as well as the UI.

| Scenario | Expected observation |
|---|---|
| Existing single-agent chat, then a multi-stage workflow | Existing notes still reach every eligible stage. Additional controls appear when useful. |
| Same model slot for Writer and Researcher, plus a manual background stage | Only the chosen stages receive the note. Per-turn and persistent modes behave alike. A manual rerun uses the applicable branch state. |
| Add, link, select Only, choose a subset, then add a stage | Creation follows the originating tab. No transient delivery to everyone. Only All agents expands automatically. The note keeps one text history. |
| Remove the current recipient while typing | The next assembly excludes it immediately. Refresh and picker dismissal preserve the row and draft. Undo, collapse, navigation, a failed write and concurrent edits behave as in §2. |
| Branch, swipe, rename, copy, remove a stage or change workflow | Assignments follow valid identities and branch position. No unexpected recipient gains access. Unresolved restrictions remain discoverable and repairable. |
| Card note linked to shared text in two chats | Changing audience in one chat leaves the other chat and library untouched. Editing the shared text follows existing link semantics. |
| Disabled, conditioned, hidden DM and HUD notes | Filters preserve activation and spoiler controls. Being listed does not imply the note is due. |
| Replacement, moved passage, macro and lore trigger | Only eligible agents see the intended change. The original private passage never reappears through the protective replacement. |
| Note tools, card tools and plugin access | Excluded stages cannot list, read, edit or toggle a restricted note by name or ID. An eligible reader still needs permission to write. |
| Shared summaries, compaction and preserved thinking | Eligible identical history remains reusable. Restricted material cannot enter another agent's summary. Unaffected prefixes and historical requests stay intact. |
| Desktop, keyboard and phone | Compact tabs, readable audience labels, large editor, one-click reassignment, Undo and predictable focus after collapse. |
