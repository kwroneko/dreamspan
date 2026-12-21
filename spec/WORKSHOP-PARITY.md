# Workshop agent sessions and shared agent execution

**Status** Implemented 2026-12-21. All sections are obsolete as proposals. See [ARCHITECTURE.md](../ARCHITECTURE.md) for the implementation and [the guide](../docs/GUIDE.md) for the user controls.

## Goal

An assistant can investigate, act, observe the result and continue a long task across turns. The user can correct it while it works. Keep model-visible history stable wherever the provider permits it. Measure behavior with tasks that require real work and a verifiable result. The examples below use synthetic data.

## Common constraints

The selected conversation path defines what happened. Stop, Resume, edits, retries, forks and swipes must preserve this rule. Recheck live grants, model consent and ownership before accessing resources. Never silently rerun effects. Keep full archival evidence separate from what was sent. Cache stable instructions and append changing facts at the tail. Human-authored instructions and quoted external data must remain distinguishable. Use existing worker transactions, receipts, versioned state and inspectors. Imported files, cards, tools and model output cannot confer trust or change permissions. Retain old sessions, customizations and provider fallbacks.

## A. Conversation fidelity

**Implemented.** Obsolete as a proposal. See ARCHITECTURE.md, “Tool result replay”.

On an unchanged path, a previous tool exchange must have the same model-visible contents during the run, after Resume and in the next reply. Use the saved shortened page when present. Keep the complete result available to the inspector and retrieval tools. Do not lose attachments or leak internal details. Test oversized results and multi-call ordering at the provider boundary. Cover GPT Responses commentary/final phases and reasoning, Claude signed thinking and grouped results, and Gemini part signatures. Test after reconstruction and compaction, including provider switches. Mid-run native compaction already exists for eligible sessions. Preserve its validation, readable fallback and opaque restore paths.

Review follow-up implemented. Shortened results and page cursors now resolve by saved result identity across posts, Resume and later turns on the selected path. Receipt-only Resume bounds the provider page and preserves the archive. See ARCHITECTURE.md, “Recovery after review”.

## B. Persistent delegation

B1. A handle identifies one child across ordinary Workshop turns. A completed child can take follow-ups with its own retained history. Resolve the latest continuation visible on the selected path, including after summarization, and reject ambiguous legacy matches. Avoid collisions even when provider call IDs repeat. Branches inherit only prior work. A follow-up on one branch stays there. Respect current permissions and model picks, keep costs per reply and attribute effects to the responsible version.

B2. Let the parent list agents, inspect status, wait for a particular child and cancel it. Keep automatic delivery and user Stop. Show effective capabilities to forks. Fresh children may inherit selected trusted instructions and references without copying the conversation. Support skill loading within the child's restricted tools and approval policy. Provide useful budget information for a long fork. Account for repeated cached input separately from new work and real cost. Preserve a hard spend ceiling. Evaluate native compaction in forks without losing the parent boundary.

B3. **Implemented 2026-12-21, obsolete as a proposal.** See ARCHITECTURE.md §16, “Detached Workshop tasks”. Explicit detached work may outlive the parent's reply. Default background calls still join it. Expose status, cancellation, progress and terminal reports, deliver once to the right branch and handle restart and revocation. No automatic external actions or authority escalation. Keep single-level delegation.

## C. Shared parallel tool execution

**Status** Implemented 2026-12-21 and obsolete as a proposal. See ARCHITECTURE.md §16, “Parallel reads” and “Scheduling and recovery”.

All agent sessions including Workshop, children, RP helpers and workflow stages can overlap independent calls in one model response. Declare concurrency safety explicitly. Default unknown tools to ordered execution. Bound concurrency and preserve provider result order and tool IDs. Serialize dependent operations, approvals where required, state mutations, terminal calls and unclassified plugins. A read classification alone is insufficient, for example generation can incur cost. Account for aggregate result budgets deterministically. Test overlap with barriers, reverse completion, errors, cancellation, Resume and mixed batches.

## D. Editable prompting

**Status** Built 2026-12-21, obsolete as a proposal: ARCHITECTURE.md §16, "Editable prompting".

Ship a forkable Workshop preset with visible editable sections covering purpose, autonomy and verification, tool use, delegation, communication and personal workspace preferences. Preserve existing customized presets and legacy workshopTurn overrides. Separate generated capability facts, side-chat scope and working directory from prose. Correct the blanket undo promise. Make generated behavioral defaults editable for RP while retaining workflow-owned stage text and placement markers. Preserve imported preset behavior and the static prefix. Permission enforcement and protocol validation remain in code.

Inheritance follow-up implemented. Presets without Workshop customization inherit the shipped purpose and behavior at assembly time. The editor supports preview, customization and a confirmed return to inheritance. The inspector identifies each inherited source. A partial set of sections remains under the preset’s control. Story requests exclude Workshop sections.

## E. User input during work

Offer Steer now alongside the existing Queue and Stop actions. Target the active Workshop reply and deliver at the next safe model boundary. Persist intent, delivery and visible provenance. Avoid breaking call/result groups. A race with completion, cancellation or reconnect must leave a visible recoverable message. Add a clarification tool for free-form input and optional choices, independent of approval grants. Pause while awaiting an answer, resume exactly once and keep Stop functional.

## F. Long tasks and verification

F1. (**Implemented** 2026-12-21; obsolete as a proposal: ARCHITECTURE.md §18 "Task list".) Expose a compact structured task list with pending, active, blocked and done items plus bounded working notes and references. Show it to the user, persist through compaction and Resume, scope to the active branch and allow revision or clearing. Test stale state, rollback and isolation.

F2. **Implemented. Obsolete as a proposal. See ARCHITECTURE.md §18.** Discover project instructions scoped to the working folder and applicable ancestors within the authorized root. Permit explicit trust bound to the exact file contents. Respect revocation and changes. Expose active sources to users. No silent execution of imported instructions.

F3. **Implemented 2026-12-21. Obsolete as a proposal. See ARCHITECTURE.md §18, Interactive commands, Input and completion, and Verification in Changes and Steps.** Support interactive command input and terminals where the sandbox supports them, bounded output, job completion notifications, stop, timeout and cleanup. Respect command grants, network policy and account isolation. Provide concise review of changed files and verification evidence. Use existing changes, command output and version tools where possible.

F4. **Implemented 2026-12-21; obsolete as a proposal, see ARCHITECTURE.md §3.12i.** Make web research, source references, browser interaction and visual checks available through enabled integrations. Reuse MCP and image inspection. Include discoverable guidance and working examples. Preserve network and capability restrictions. Never treat fetched content as instructions.

## G. Evaluation

**Status** Implemented 2026-12-21, obsolete as a proposal. See [Workshop behavioral evaluation](../ARCHITECTURE.md) for the commands, isolation and scoring.

Supply a repeatable behavioral evaluation with synthetic tasks for code changes and tests, editing, research with evidence, delegation across turns, conflicting directions, interruption, compaction and tool failures. Compare task completion, unnecessary calls, recovery, cost, cache use and constraint retention. Provide offline checks and opt-in GPT, Claude and Gemini execution using explicit test credentials. Never use live user data. Report missing providers separately.

## Delivery

Develop independently in worktrees. Require a separate adversarial review of each milestone, targeted checks and a documented implementation record. Merge independent changes as ready. Later work can proceed during review. Record follow-up fixes explicitly.
