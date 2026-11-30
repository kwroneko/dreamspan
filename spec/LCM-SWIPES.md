# Summary swipes

**Status**: Built, 2026-11-30 (job lcm-swipes); obsolete as an implementation proposal: ARCHITECTURE §16 "Summary swipes" records what is implemented. The [P] decisions below stay Proposed until the owner confirms them. Proposed, 2026-11-30. Items are marked as in DESIGN.md: **[D]** the owner stated or confirmed it, **[P]** proposed here and not confirmed, **[O]** open. The [D] items new to this document are the owner's points of 2026-11-30, quoted or condensed in §0 and entered in DESIGN §8; every other [D] cited is an existing DESIGN entry and binding.

Scope: summaries (LCM, ARCHITECTURE §16) get the versioning semantics and the UI of messages' swipes. This document maps every summary concept that exists today to its swipe equivalent, says what is stored, what each action writes, and what each branch sees.

---

## 0. The owner's points (2026-11-30)

- **[D]** Summaries have swipes, with the same swipe UI as messages. Instead of regenerating (Re-summarize), you request a new swipe and can switch back, so it's noncommittal.
- **[D]** A new swipe is generated from the current version of the chat: the current text of the covered messages and, for level 2 and up, the currently selected swipes of the underlying summaries. So after editing a source message you swipe to update the summary.
- **[D]** Editing a generated swipe saves it as a new swipe, exactly as with normal messages. Versioning works the same as for messages: whatever messages do for edits, versions and history, summaries do too.
- **[D]** "Reset summaries" deletes the branch's current summaries; it doesn't swipe them, since a fresh run can produce different ranges. It affects only the current branch.
- **[D]** (hard rule, restated) An action on one branch never changes any other branch's current state. Summaries must be consistent with how messages implement swipe selection and edits on messages shared by several branches.
- **[D]** (implied by the owner, as today) Automatic redos add a swipe; they never replace a user-edited selection automatically.

## 1. How messages do it (the model to copy)

From ARCHITECTURE §3.8 and §3.10:

- A message's **swipes belong to the message**: a swipe made in any branch is in every branch's picker there (CHATS.md "Forks", owner 2026-10-26).
- **Which swipe a branch shows** is a `select` override of that branch (`fork_overrides`), read through the branch's lineage: a branch made later inherits the choice; a branch made before or beside never sees it.
- **Editing a model's swipe** makes a new version (a human one) and selects it in the branch (`AddSelectedVersion`); the edit draft moves to it.
- **Editing a human swipe amends it**: in place when no other branch shows it, otherwise the branch gets its own copy standing in for it (`replace` override), so the other branches keep their text. Its earlier text goes to its amendment history.
- **A history edit** (Search and replace, agent rewrite) replaces the text a branch shows (`replace`), it doesn't add a swipe.
- **›** past the last swipe generates another; selecting an existing swipe isn't "chatting in" the branch.
- The edit draft keeps its history across saves (`summary_edit` drafts already do the same for summaries).

## 2. The mapping

| Today | With swipes |
|---|---|
| A summary row (`summaries`) with revisions (`summary_revisions`) | Unchanged storage. The **summary** the user sees is a **swipe group**: the original row and every row written again from it over the same level, range and view (§3.1). |
| A revision of origin `generated` or `imported` | A **swipe**. |
| A revision of origin `user` (an edit) | A **swipe** written by the user. |
| A re-summarized row (`summarization_jobs.source_summary_id`, same range) | A **row of the same group**; its generated revision is a swipe of the summary. |
| `summary_revision` override (the row's text in a branch) | Unchanged: the text the branch shows for that row. |
| `summary_choice` override (redirect to a replacement row) | Superseded by **`summary_swipe`** (§3.2): the branch's pick of one row of the group, exclusive. Existing `summary_choice` rows keep their meaning for groups the branch never swiped. |
| "Revisions (n)" in the ⋯ menu, "Use" | Removed. The swipe arrows and the counter's picker (the message's `Versions`/`VersionPicker`). |
| "Re-summarize" in the ⋯ menu | Removed. **›** on the last swipe generates a new swipe at once (§4.2). |
| "Redo next reply" badge | Removed. The › control shows a new swipe on its way (pressed and disabled while it is queued or written). |
| "Newer text" badge (`replacementAvailable`) | Removed: a newer swipe is counted in `k/n`. |
| "Edited", "Imported", "Changed by agent", "Stale", "Failed", "Cut short" badges | Kept, for the swipe shown. |
| Edit (pencil, double-click, timeline and side panel editors) | Unchanged editors; Save writes a new swipe or amends a user swipe (§4.3). |
| Stale mark, automatic repair with the next reply | Kept; a repair adds a swipe (§5). |
| Provenance popover, request inspector, "from ~N tokens" | Per swipe (§7). |
| Reset summaries | Unchanged: retires the branch's summaries, not swipes (§8). |

## 3. Stored shape

### 3.1 Swipe groups **[P]**

A group is a root row and the rows written again from it. `summaries.swipe_of` (new column) names the root; it is NULL on a root. A row joins its source's group when its job (`summarization_jobs.source_summary_id`) names a row of the group **and** the new row has the same level, first and last slot and view (`audience_json`). Otherwise it is a summary of its own, as today:

- an absorption (`absorbed_parent_id`) changes the range: not a swipe;
- a stale summary longer than 128 messages is written again in parts (`MAX_REFRESH_SLOTS`): the parts have other ranges, so they're new summaries, and the old one stays a candidate as today **[P]**;
- a summary over a range that lost or gained slots (moves, insertions) is planned over the new range: a new summary.

The column is set once, when the row is inserted, and is immutable like the rest of a summary's identity (the `summaries_immutable` trigger covers it). A second column, `summaries.swipe_pinned` (0/1), says the row is used only where a branch picked it (§6): 1 for every row added to a group from now on, 0 for rows that joined a group before this change, so the layer of every existing branch stays what it was (§9).

The swipes of a group are the revisions of its rows that aren't amendments (§3.3), in creation order (`summary_revisions.seq`). Their number is the swipe's place in that list: "2/3".

### 3.2 The branch's pick **[P]**

`summary_swipe` (new override kind): target the group's root, value the row the branch uses. With `summary_revision` on that row (the text), it is the branch's swipe. Both are per-branch rows read through the lineage (`effectiveOverride`), exactly as a message's `select`.

- Where a branch's lineage has a `summary_swipe` for a group, the layer, the planner and coverage consider only the chosen row of that group.
- Where it has none, the group's rows compete as today (freshness, then the newest), except rows with `swipe_pinned = 1`, which only a pick brings in.
- `summary_choice` is no longer written. Existing rows still redirect as before where the branch has no `summary_swipe` for the group.

### 3.3 Amendments **[P]**

`summary_revisions.amends_revision_id` (new column): NULL for a swipe; for an amendment, the swipe it amends (always the swipe itself, never another amendment, so a chain of amendments is flat). `summary_replace` (new override kind): target a swipe, value its amendment; the text a branch shows for that swipe wherever it is picked. Both are written by an edit of a user swipe (§4.3); a history edit writes `amends_revision_id` on its changeset revision too, so it doesn't count as a swipe.

Messages amend in place when no other branch shows the version, and copy otherwise. Summary revisions are immutable (DESIGN §8 "keeping every intermediate summary"; LCM.md §3 "Nothing lost"), so an amendment is always a new revision placed by the branch's `summary_replace`: the "copy" case of messages, every time. The difference from messages shows only in a branch that has the swipe in its picker without showing it: there the swipe keeps its old text. That is what the branch rule asks for anyway, and no branch's current state changes **[P]**.

## 4. Actions

### 4.1 Stepping and picking

‹ and › between existing swipes, and a pick in the counter's list, select a swipe in the branch in view: `SelectSummaryRevision` (kept name; it now takes any swipe of the group, on any of its rows) writes `summary_swipe` (root → the swipe's row) and `summary_revision` (row → the swipe's text in this branch: its `summary_replace` amendment, else the swipe). One writer transaction, with the summary's row version as the stale-write guard. It isn't chatting in the branch (§3.8 "The current fork"), and it starts no generation.

### 4.2 Generating a new swipe **[D]** (owner, 2026-11-30)

› on the last swipe generates a new swipe at once, as a message's › does ("Generate another swipe of this summary"): it is an explicit user action, so it doesn't wait for the next reply. The click (`GenerateSummarySwipe`) writes the branch's request for the summary and answers it in the same call: the job is planned as a reply plans a request, enqueued in the branch as explicit and interactive work (claimed first, whatever the chat's "when" setting), and run by the summary pool with the chat's summary model, as all summary work is. While it is queued or being written, › shows pressed and disabled ("A new swipe is queued to be written" / "is being written"), and a click adds nothing. When it can't start (summaries off, no summary model, summarizing paused), the click says why and leaves no request behind. It costs one summary request outside the reply's warm cache.

The earlier proposal, an ask answered by the next reply and cancelled by pressing › again, is withdrawn. Automatic redos (a stale generated swipe written again, §5) still run with the next reply. By the same rule, Retry on a failed summary or a job that gave up starts at once too (`RetrySummary`, the same path, with an optional model), showing its retry queued or being written the same way (pressed and disabled, its text unchanged). No click leaves a request for a reply to answer; requests stored before still are.

The new swipe is written from the current chat: a level 1 from the branch's current messages (its job reads the chain as the branch shows it), a level 2 and up from the swipes the branch currently picks for its parts (the planner's `recreate` uses each part's selected row and revision). This is how Re-summarize already reads its inputs, so nothing changes in assembly.

When it lands (`CompleteSummary`), it joins the group (`swipe_of`, `swipe_pinned = 1`) and is picked in the job's branch (`summary_swipe`, `summary_revision`): the user asked for it, as with a message's ›, even over a swipe the user wrote. Branches made from that branch later inherit the pick; others don't see it (§6).

### 4.3 Editing

The editors (timeline in place, side panel box, the summary's text tab) are unchanged and share one draft per summary and branch (`summaryDraft.ts`). Save (`EditSummary`) acts on the swipe the branch shows:

- **a generated or imported swipe**: a new revision of origin `user` on the same row, a new swipe at the end of the list, picked in the branch (`summary_revision`, `summary_swipe`). It keeps the row's inputs, so its freshness is the swipe it was edited from: editing a summary doesn't make it fresh.
- **a swipe the user wrote** (origin `user`, or text a history edit changed): an amendment (§3.3): a new revision with `amends_revision_id` the swipe, `summary_replace` and `summary_revision` in the branch. The swipe count doesn't change; other branches keep the earlier text.

The draft commits with the save and keeps its history, as today (`committed_revision`). The counter shows the new swipe ("3/3"); a message's "Saved as swipe N" note isn't repeated for summaries.

### 4.4 What else stays

- Refusal detection, failed summaries and Retry (with its model picker) are unchanged. A failed summary has no swipes to step through.
- Search and replace over summaries (History edits) changes the text the branch shows (`summary_revision` to a `changeset` revision, now marked as an amendment), as a history edit of a message replaces its text in the branch.
- The agent's `expand_summary` and summary search read what the branch shows.

## 5. Automatic redos **[D]/[P]**

- **[D]** A redo adds a swipe; it never replaces a user-edited selection automatically. As today, a stale summary whose shown swipe the user wrote is flagged (the Stale mark, its hover: "Your text is kept. Use › for a new swipe from the current messages."), never rewritten without an ask.
- **[P]** A stale summary whose shown swipe is generated or imported is written again with the next reply (unchanged planner), and the result joins the group as a new swipe. On landing it is picked in the job's branch only if that branch still shows the swipe the job was written from; if the user picked another swipe meanwhile, the new swipe is added without being picked. Either way the user can swipe back: the old swipe and its text stay.
- **[P]** The planner sees one row per group: the branch's pick, else the competing rows as today (§3.2), so it repairs the swipe the branch shows and nothing else.

## 6. The branch rule

Every write in §4 and §5 is an override of the branch in view (or the job's branch), so:

| Action in branch F | F | Branch G made from F afterwards | Branch H made before, or a sibling |
|---|---|---|---|
| Pick a swipe | shows it | inherits the pick | unchanged |
| Generate a new swipe | its job runs at once, › pressed until it lands | a job already running stays F's | unchanged |
| New swipe lands | picked (generated by ›, or repair of the shown swipe) | inherits the pick | **unchanged**: the new row is pinned, so H's layer can't take it by freshness; it is in H's list, and H can pick it |
| Edit a generated swipe | new user swipe, picked | inherits | unchanged; the new swipe is in its list |
| Amend a user swipe | new text | inherits | keeps the old text |
| Reset summaries | its summaries retired | made after: starts with F's new summaries | keeps and uses what it had |

A summary covers messages shared by several branches (a shared prefix), and its rows are shared material, like a message's versions. Freshness is per branch (`readSummary` in the branch's view), the swipe list is shared (all rows of the group), the pick and the text are per branch. This is how `lcmFork.ts` already treats revisions and choices; the change adds only the exclusive pick and pinned rows.

What isn't covered: a higher-level summary picks its parts' revisions at the time it was written (`summary_parents.parent_revision_id`). Picking another swipe of a part in F makes F's condensation stale in F only; G and H, which still show the old part, keep it fresh.

## 7. Per-swipe information **[P]**

- **Stale mark**: per swipe as the branch shows it (`fresh`). Swipes of one group can differ: an older swipe over the old text of a message is stale, the new one fresh. Switching to an older swipe shows its mark; nothing is written to make it fresh.
- **Higher levels**: a condensation is fresh only while every part shows the swipe it condensed. Switching a part's swipe makes the condensations over it stale in the branch; the next reply's pass writes them again as new swipes (§5), unless the user wrote the condensation's shown swipe, which is flagged. Switching back makes them fresh again with no request (LCM.md §3 "A swipe back makes it fresh again").
- **Provenance popover and request inspector**: a generated swipe is its own row, so Details and the inspector link of the summary shown are that swipe's generation; for a swipe the user wrote, the generation of the row it was edited from.
- **"~X tokens from ~N"**: X is the swipe's text; N is what its row compacted (`summaries.input_token_count`), the same for every swipe of a row and its edits, and each row's own (a new swipe of a level 1 counts the messages as they are now).
- **The counter's list** shows for each swipe its number, who wrote it (the model, "Written by you", "Imported", "Changed by Search and replace"), when and its text, with text search, sort and Compare, as for messages. Stale shows on the swipe shown only: a swipe's freshness is read where it is used. Star and Hide aren't offered: summaries have no flags, and no new storage is added for them **[P]**.

## 8. Reset summaries **[D]**

Unchanged in behaviour: every summary on the branch's path, every row of every group and every swipe, stops being used in the branch (`summary_superseded` to itself), its asks and work end, and summarizing starts again from the first message. Other branches keep theirs. A new run can cut different ranges, so its summaries are new groups, not swipes of the old ones.

## 9. Cache and cost **[P]**

- A different swipe is different text in the summary block: the provider's cached prefix holds up to the summary before it and is written again from it (as an edit or a replacement does today: ARCHITECTURE §16 "Budget and cache"). The cache estimate names it "Summary of messages A–B replaced."
- Stepping and picking cost no request. A new swipe costs one summary request at once, outside the reply's warm cache (owner, 2026-11-30, §4.2); a switched level-1 swipe under condensations costs one condensation per level above it with the next reply (only for generated condensations).
- Swiping back and forth between two existing swipes costs nothing but the cache write of the changed block on the next reply.

## 10. Migration

Prod has real data (no wipes). Migration `0040_summary_swipes`:

1. Adds `summaries.swipe_of`, `summaries.swipe_pinned` (default 0) and `summary_revisions.amends_revision_id`, with indexes.
2. Fills `swipe_of` for every existing row written again from another over the same level, range and view, following `source_summary_id` back to the first row (recursive), with `swipe_pinned = 0`, so every branch's layer selects exactly what it selected before.
3. Keeps every revision as a swipe (`amends_revision_id` NULL): repeated edits made before become separate swipes, nothing is merged or lost, and every branch keeps the revision it shows.
4. Recreates `summaries_immutable` with the new columns frozen, and adds the triggers for `summary_swipe` and `summary_replace` overrides.

Nothing else moves: overrides, choices, requests and drafts stay as they are.

## 11. Decisions this document proposes

1. The swipe group: same level, range and view, linked by the job that wrote it again (§3.1). Parts of a long summary written again in parts aren't swipes.
2. The exclusive per-branch pick `summary_swipe`, and pinned rows that only a pick brings in, so a swipe landing in one branch never changes another's layer (§3.2, §6).
3. Amendments are always per-branch replacements (the messages' copy case), since revisions are immutable (§3.3).
4. › on the last swipe generates a new swipe at once (§4.2): decided by the owner, 2026-11-30.
5. A swipe landing after the user moved to another swipe is added without being picked (§5).
6. An imported swipe is edited like a generated one: a new swipe (§4.3).
7. A user swipe's provenance is the generation it was edited from (§7).
8. No star or hide for summary swipes (§7).
9. Existing revisions all stay separate swipes after the migration (§10).
