# Persistent workflow agents, independent summaries and the agent history browser

<<<<<<< HEAD
**Status** — Implementation in progress. See [ARCHITECTURE.md](../ARCHITECTURE.md) for completed milestones.
||||||| parent of f112cc1b0 (Resume interrupted workflow stages from durable transcripts and receipts)
**Status** — Design draft, 2026-12-21. Partly implemented: which runs replay, per-stage history starts, compaction while a stage runs, resuming a turn of several stages, and split-swipe and manual-run records are in [ARCHITECTURE.md](../ARCHITECTURE.md) ("Persistent story stages"). The rest of this document is not implemented. This is the follow-up to [Thinking preservation §8.2](THINKING-PRESERVATION.md#82-phase-3--multi-stage-persistent-workflow-agents-dedicated-follow-up-design-p--o) and [Workflows](WORKFLOWS.md). It covers story workflows. [ARCHITECTURE.md](../ARCHITECTURE.md) records the current implementation.
=======
**Status** — Design draft, 2026-12-21. Partly implemented: which runs replay, per-stage history starts, compaction while a stage runs, resuming blocking and background stages from checkpoints, safe step edits, and split-swipe and manual-run records are in [ARCHITECTURE.md](../ARCHITECTURE.md) ("Persistent story stages"). The rest of this document is not implemented. This is the follow-up to [Thinking preservation §8.2](THINKING-PRESERVATION.md#82-phase-3--multi-stage-persistent-workflow-agents-dedicated-follow-up-design-p--o) and [Workflows](WORKFLOWS.md). It covers story workflows. [ARCHITECTURE.md](../ARCHITECTURE.md) records the current implementation.
>>>>>>> f112cc1b0 (Resume interrupted workflow stages from durable transcripts and receipts)

**[D] Decided** records what the owner stated or confirmed on 2026-12-21. **[P] Proposed** covers implementation and interaction details. A heading's status applies to its section unless a paragraph has its own marker.

## 1. What the user can rely on [D]

- Each persistent agent manages its **entire** context independently, including the story it sees and its own work together. This includes a persistent Writer, upstream and downstream stages and background agents. Two agents using the same model, preset and tools still have independent histories.
- There is one story. Messages, edits, swipes and branches remain the common reference points. A newly persistent agent starts with the same history a per-turn agent would receive, including the chat's applicable LCM summaries and verbatim remainder. Enabling persistence alone triggers no backfill and adds no earlier per-turn tool traces.
- Each agent decides when and how far to compact under its own budget. Agents can reuse the same summary wherever their underlying history is identical. Once their histories diverge, each agent summarizes the story and its private work together over the divergent range.
- A busy agent can compact several times while the Writer keeps every message verbatim. Compaction of one agent alone must leave other agents' context, summary boundaries, cache prefixes and preserved thinking unchanged.
- The sidebar offers agent tabs for summaries and settings. Secondary agents follow Main's **policy** by default. Each resolves it with its own model and thinking settings.
- The story remains readable as it is today. The reader chooses whose summary coverage to display. The agent history browser is a separate, first-class part of this feature. A workflow author can watch one agent work across turns, see what it received and handed off, and investigate a particular request.

### Worked example [P]

After 20 turns the Writer uses about 46k tokens (12k fixed, 30k story, 4k tools). Researcher uses about 123k (8k fixed, 30k story, 85k tools). Both models have 128k windows. With an 8k reply reserve the Researcher already needs room before another request. A planner observing 30k of prose misses this.

Suppose Researcher compacts through message 32 while Writer has summarized through message 12. Message 24 is still ordinary prose for Writer. Researcher sees its own summary of the research and story over that range. The user can open message 24 in either view and inspect the same original turn. Later, when Writer summarizes through message 28, nothing changes in Researcher's history.

## 2. Current implementation and the gaps

- [Assembly sources](../packages/server/src/db/assemblySources.ts) select stage transcripts and reminders. [Prompt costing](../packages/server/src/assembler/st.ts) can count those traces. [History fitting](../packages/server/src/assembler/stages.ts) can cut older unsummarized turns when they no longer fit. The selected summary cursor also determines where replay of original turns starts.
- [LCM planning](../packages/server/src/db/lcmPlanning.ts) plans story work by path and audience. [Transcript costing](../packages/server/src/db/workshopTranscript.ts) is gated by chat kind. A story summary can advance past a stage's private work without ever receiving that work as input.
- [Native selection](../packages/server/src/assembler/lcm.ts) and [inline requests](../packages/server/src/assembler/pipeline.ts) have stage IDs. [Scheduled compaction](../packages/server/src/lcm/Summarizer.ts) still uses the reply scope. [In-run compaction](../packages/server/src/agent/session.ts) follows the Workshop capability. Growing story runs can lose reply room and ultimately fail.
- [Provider compaction listing and conversion](../packages/server/src/db/thinkingPreservation.ts) allow an unfiltered list and conversion to an ordinary shared summary. [The panel](../packages/client/src/features/chat/SummaryPanel.tsx) currently requests that list without a stage filter. A private signed summary could become shared through conversion.
- [The timeline](../packages/client/src/features/chat/timelineParts.ts) already substitutes summaries for ranges of messages. [Summaries of](../packages/client/src/features/chat/SummaryViewer.tsx) already changes the character whose coverage is shown. Neither the per-turn rollout display nor the Request Inspector supplies a continuous history of one agent.

## 3. What belongs to an agent

### Starting with the chat's LCM [D]

Suppose Researcher first becomes persistent after message 100.

| Range | What Researcher receives |
|---|---|
| 1–80 | The existing chat summaries that a per-turn stage would read on this branch and in this character view. |
| 81–100 | The same verbatim story messages. If the chat later summarizes exactly these inputs, Researcher can reuse that summary when it needs to compact. |
| 101–120 | Researcher now has private tool calls and results interleaved with the story. Its summary must cover both. A prose-only chat summary of these messages cannot replace them. |

Researcher can later condense inherited summaries and its own summaries together. The resulting parent belongs to Researcher. The original shared children remain available to the chat. Creating a chat summary never forces Researcher's boundary to move.

The agent measures the inherited history against its own available room. If it fits, starting persistence needs no new summary calls. If it is too large, use the normal compaction rules for that agent, reusing valid coverage and doing only the work needed to fit. Ordinary planning continues on subsequent turns.

### Reuse and divergence [P]

Use the [existing per-character summary selection](../packages/server/src/db/lcmLayer.ts) as a precedent. Let several histories reference the same immutable summary revision. Keep each agent's selected revisions, cursor, jobs and budget independent.

- Apply [note audiences](NOTE-AUDIENCES.md) to per-turn and persistent stages alike. Check the notes that actually influenced a summary, including through macros and replacements, before sharing it. A change to an unrelated note leaves eligible history reusable.
- Validate the ordered visible inputs, versions, amendments, relevant prior context and child revisions. Matching message numbers alone cannot establish equivalence. A retained handoff, cue or tool exchange can be the first difference, even inside a turn. Require the same visibility and exclude any summary informed by another agent's private context.
- If the chat summarizes messages 81–110 across the first private exchange, keep the valid prefix through 80. Reuse an eligible child covering 81–100 if available. Otherwise retain those messages verbatim until the agent needs to summarize them. Never slice summary text or let the chat's cursor skip the exchange.
- An agent editing, regenerating or swiping an inherited summary selects its own revision. Other histories keep their selections. Revalidate affected references when the underlying story changes. A private parent cannot become shared merely because it has shared children.
- This reuse rule applies to LCM. Signed and opaque provider artifacts still require their own scope, prefix and visibility checks.

### Re-enabling persistence [P]

Resume the same agent's valid persistent history on the selected branch. Include eligible story events from the intervening per-turn period and apply the same reuse checks. Keep per-turn tool traces available for inspection only. Record continuity at execution time so changing today's setting cannot retroactively make those traces persistent. Turning persistence off leaves the saved history intact.

### Identity, visibility and lineage [P]

Use a stable identity within a chat for each persistent workflow stage. Distinguish the workflow and the stage's durable identity. A display name, model slot, execution order or bare stage slug reused in another workflow cannot identify an agent. Preserve identity on rename, reorder, model and preset changes. Keep the historical name and workflow revision with the run. A duplicate starts independently. A retired agent remains inspectable on paths where it ran.

Main names the settings source. Writer names the reply role in the current workflow. Resolve both explicitly before selecting a history. For example, a per-turn Writer displays ordinary story coverage, while a persistent Writer displays its own. The existing empty reply stage ID alone cannot distinguish these cases.

Keep three questions separate in storage, planning and reads.

| Question | Required information |
|---|---|
| Whose history is it? | Chat and agent identity, or the ordinary story context |
| Which history is selected? | Branch display path, selected versions, stage attempts and applicable knowledge/character view |
| Which representation is usable? | LCM selection and revisions, or compatible native artifact, provider scope and prefix requirements |

Preserve the current speaker and thread visibility rules within each agent. Validate private inputs as well as messages. A later viewer must not learn a hidden turn through a tool result, handoff, condensation, native artifact or search hit. If visibility cannot be established, withhold the affected material and report why. Keep native compaction disabled where current visibility restrictions require it.

Plain stories and per-turn stages continue to use ordinary story history. A persistent Writer's private summaries cannot serve as the ordinary prose summaries for per-turn stages. Maintain ordinary story coverage when a consumer needs it, without scheduling a duplicate prose pass for every persistent agent. Workshops retain their existing single-context behaviour. A spawned helper remains subject to its own isolation rules. Only information returned to the parent enters the parent's history.

### One ordered history for assembly, planning and inspection [P]

Build a shared server-side reader over existing version, stage, reminder, rollout and summary records. Reference the selected story messages and immutable transcript segments. Avoid copying a chat or concatenating successive request snapshots, which repeat the same prefix. Preserve the order in which the agent encountered items, even when parallel agents finished out of order.

- Include visible story inputs, persistent turn cues, incoming briefs, the stage's own replayable assistant/tool exchanges and outgoing handoffs, and any other inputs actually retained for this agent. Keep sources and destinations. Honour explicit workflow sharing, including permitted reply reasoning. Never import an unrelated stage's trace.
- Upstream Researcher works before the Writer's reply. Its next replay can include that reply after its own work. A downstream Reviewer may receive the reply before its first call. A skipped stage accumulates eligible story events up to its next invocation. Distinguish events waiting to be delivered from events already received.
- Read a blocking stage's own segment of a combined rollout and a background stage's own independently persisted rollout. Track the selected attempt even when a manual rerun changes no message text or version ID. Preserve failed, cancelled and superseded attempts for inspection under existing retention rules. Only selected, replayable work enters future context.
- Distinguish the original record, what was actually sent on a particular request, and the projection for a future request. Volatile instructions, filtered thinking and expired handoffs can be historically visible without entering future replay. Use recorded requests for exact wire details. Never infer that a stage saw something merely because it appears on the final story path.

### Exact coverage [P]

An agent's history can grow by more than a model window inside one story message. Give every covered interval stable endpoints within the sequence, including the rollout, stage segment and item boundary when necessary. Record the ordered inputs, selected versions and amendments, actual attempt, reminders, visibility and child revisions needed to validate it. Message numbers are for navigation.

For example, one Researcher run has ten tool exchanges. A compaction covers the previous history through exchange six. On resume the agent receives that artifact and exchanges seven onward exactly once. The eventual Writer reply is still uncovered. A second compaction can extend the first. Neither event justifies marking the whole story message summarized.

For every active context, account for each eligible item once through a selected summary, native artifact, verbatim input or explicit omission. No gaps at a native/LCM boundary, duplicate tool results or dangling tool calls. Retain the originals and intermediate summaries. Keep [summary swipes](LCM-SWIPES.md), revisions and expansion meaningful at each level.

## 4. Compaction lifecycle

### Settings inheritance [D]

Use the existing **Summaries / Settings** control under tabs for Main and each persistent secondary agent. The tabs follow the Model and Prompt preset interaction, keyed by agent even when slots coincide. Main is the Writer's settings source. Following Main inherits the configured values before any model-specific choice, fitting or threshold clamping.

| Inherited policy | Agent's effective thinking | Eligible native support | Result when compaction is due |
|---|---|---|---|
| Auto | All or last N | Yes | Native |
| Auto | Off | Yes | LCM |
| Auto | All | No | LCM |
| LCM | Any | Any | LCM |

### Settings resolution [P]

1. Resolve Main from the existing account and branch settings. Apply branch-local agent overrides. Show **Following Main**, customized fields and a way to restore inheritance. An explicit fixed model or preset stays fixed. “Same as current” means the selected agent's model or preset. Preserve the existing account fallback semantics.
2. Resolve the stage's effective thinking mode, model, route, preset, tool declarations and visibility. Apply [the compaction policy](../packages/shared/src/lcmSettings.ts), including Native's preference when supported. Show the effective method and explain fallbacks. Fit target/maximum pairs and chunk sizes to this agent and the chosen summarizer. Keep the inherited values intact when fitting.
3. Include enablement, timing, sizes, summary model, instructions, send-with preset, notes, style and compaction preference. A workflow author can customize a stage's summary instruction to retain findings, unresolved questions and commitments. A Main change updates followers. Preview affected agents, estimated calls and cost before a backfill or reset. Keep a reset confined to the selected history unless explicitly applied to others.

### Planning and execution [P]

- Measure the effective request for the agent about to run. Include the fixed prefix, tools, images, replayable thinking, summaries, handoffs, actual private trace, story, volatile tail, reply reserve and safety margin. Use the same token accounting as assembly. Distinguish measured provider usage from estimates. Recheck on model switches, refusal retries and resume.
- Run the existing recent target/maximum and summary-layer maintenance logic independently. Plan after that stage's committed work when configured for after-reply, including late background completion. Recheck before its next invocation, including manual runs. Avoid charging dormant stages for every story turn. A pending job blocks only a stage that needs its result and dependants already waiting on that stage.
- Check for eligible existing coverage before scheduling paid work. A new L1 summarizes the agent's complete eligible sequence over the chosen range. Condensation reads the agent's selected children in order, including inherited revisions. Include the relationship between story events, tool findings, decisions and outstanding work. Use the live prefix and tool declarations when eligible for cache reuse. Respect raw or alternate summarizer choices and the existing handling of untrusted data, secrets, revocable sources and thinking. Summary generation must not execute recorded actions.
- Generalize the [Workshop compactor](../packages/server/src/agent/workshopCompactor.ts) to persistent story runs. Check before each subsequent model request, including after a large result, on image pressure and on resume. Cut at complete exchanges. Preserve the unfinished task and newest needed inputs. Fit or split oversized material for the summarizer without claiming coverage of unseen input. Persist the result and checkpoint before continuing. Integrate it into later turns and ordinary maintenance.
- Apply the same identity and input validation to inline, on-demand and in-run native compaction. Honour provider minima and compatibility. Never wait for an inline threshold beyond the safe request budget. Use eligible LCM fallback when necessary. On a model change, use compatible readable handoff, eligible LCM or reconstruct from originals. Preserve switch-back. An opaque artifact stays opaque. Converting a readable artifact keeps the same agent, visibility and exact interval, or is refused if those cannot be represented.
- Keep established use/wait/omit behaviour explicit for each agent. Report pending, failed, stale and omitted ranges. With summaries disabled show the actual history cut or elision. If an indivisible input or required prefix cannot fit, report the responsible stage and cause. Preserve recoverable work and offer the existing retry/resume paths where safe. Never report a truncation as successful compaction or rerun a completed side effect to make room.
- Expire persisted handoffs from a recipient's raw replay according to **that recipient's** coverage. Sender compaction cannot retract a delivered brief. Recalculate thinking validity, cache checkpoints and history start for the affected context. Preserve other contexts unless an actual shared input changed.

## 5. Story timeline and sidebar

### Two independent choices [D]

**Messages / Summaries** chooses how to read the story. **Agent** chooses whose compaction is shown. Default to Writer. Keep the compact agent selector on the existing sticky bar synchronized with the sidebar agent tabs in this pane. A reader can compare Writer and Researcher side by side. Selecting an agent for inspection never changes who runs, what gets sent or which model slot is active.

| Surface | Selecting Researcher |
|---|---|
| Messages | Same story rows, numbering, edits, swipes and actions. Expanding a turn still shows all agents' activity. |
| Coverage | Researcher's summary icons, group lines, coverage rail, boundary, counts, pending work and omissions. |
| Summaries | Substitute Researcher's selected hierarchy for covered ranges. Keep later story messages. Expand through children to the ordinary original messages, including all stages' expandable activity. |
| Sidebar | Researcher's summaries, native artifacts, jobs, settings, costs and errors. Links, edits, retries, swipes, reset and conversion target that agent. |

### Interaction details [P]

- Mark inherited summaries **Shared with chat** and explain that edits here affect the selected agent only. Count inherited text against the agent's context budget without charging the original summary request again.
- Hide the extra controls when there is only one ordinary context. With several agents, the sidebar selector remains available even when the selected agent has no summaries, summaries are off or the sticky bar has scrolled away. Label the displayed agent on the boundary and any private summary outside the panel. Keep the existing character **Summaries of** choice independent where applicable.
- Keep the agent choice in each pane's URL alongside the timeline mode, rail and character choice. Opening beside carries the current selection initially. Subsequent choices stay local. Keep in-progress edits keyed to their original summary. Reject late responses from the previous selection. A link to an unavailable agent reports that condition rather than silently presenting Writer's data as its history.
- Extend [reading position preservation](../packages/client/src/features/chat/SummaryBar.tsx). Anchor the switch to the story message being read, or the first message of the summary being read. Locate it in the new agent's coverage. Keep the same message if uncovered and the corresponding summary if covered in Summaries mode. Preserve the screen position of unaffected messages. With no coverage show originals and retain the user's chosen mode for the next switch.
- Show a partial-turn compaction at the relevant message with an **Open agent history** link. Only fully covered story inputs can be substituted. Keep the original message once if any of it is still needed. Group multiple internal boundaries at that turn into one compact indication. Show opaque coverage with a labelled placeholder and access to originals. Never invent summary text.
- The selected agent's context breakdown shows effective window, usage, reserve, remaining room, compaction method and current thinking/cache state. Surface overflow, blocking failures and active compaction on the responsible agent tab even when another is selected. Identify the affected agent in any send warning.
- Keep the story composer and its next-reply indicators tied to the actual workflow. Label agent-specific estimates in the sidebar and browser. Mark unknown inputs, such as a future upstream handoff, as pending. Do not present an estimate as a completed request.
- Scope history search, summary jumps and edit previews to the same selection. A shared story edit can invalidate several agents' summaries. Show that impact without rewriting other agents' private summaries as part of a search scoped to one.

## 6. Agent history browser

**Implementation note** — The page, paging, attempts, links, live updates and the stage card entry exist ([ARCHITECTURE.md](../ARCHITECTURE.md), "Agent history"). Still to come: an agent's own summaries in its Summaries view and expanding a summary into the agent events it covers, which need independent compaction (§4), and the entry on the Summaries tab.

### Purpose and entry [D]

Ship a dedicated read-only history browser with this feature. Its main use is monitoring and developing workflows. A user should be able to follow a single agent across turns, see what prompted an action, check what the agent handed off and find where earlier work left context. The Request Inspector remains the destination for an exact provider request.

Open it from **Open agent history** on the agent's Summaries tab or from a stage in an expanded turn. Display story inputs and the agent's own activity as chronological entries, including tool calls, results, recorded reasoning, handoffs and compactions. Support original history and summaries, expansion, and navigation to the story and requests.

### Following a workflow [P]

1. The author opens Researcher beside the story while a run is in progress. The browser identifies the branch, agent, model, stage position and run state. Opening from a particular turn selects that attempt at the matching event. Opening from the sidebar lands at the live end by default. On a phone use the current pane and restore the story's position on Back.
2. The author sees the incoming story message and stage cue, a tool call start, its result and an outgoing brief to Writer. The result appears under its call. A pending call is visibly pending. The user can expand its arguments, result or error, inspect the associated request, and follow the brief to its recipient where available.
3. Writer's finished reply appears in Researcher's history when delivered. A downstream Reviewer can show that same reply *before* its tools. Link back to the exact story version. If a stage skipped a turn, show the gap and later catch-up accurately. Keep delivery, completion and event order distinguishable.
4. The author scrolls up to investigate an earlier call. Streaming continues without moving their place. A new-activity indicator takes them back to live. On reconnect, catch up from a durable position and reconcile streaming entries with completed records. Never duplicate a tool call or lose a transition when background work finishes after the Writer.
5. The author sees a compaction during the run, opens the covered inputs, then inspects the first request after it. They can tell which raw results survived, what was summarized and whether preserved thinking reset. A repeated tool call can be traced to an agent decision, a retry or a different attempt.

### Reading and diagnosis [P]

- Mark where persistent replay began. Expanding inherited summaries reveals the common story inputs. Keep earlier per-turn attempts distinguishable from the agent's retained history, even when the ordinary story view lets the user inspect every stage.
- Use **History / Summaries** in the browser. History preserves the original chronological record with compaction markers. Summaries shows the agent's active representation and verbatim remainder. Expanding a leaf reveals the covered agent events, including partial turns. Expanding the same leaf in the story reveals story messages. Navigation between the two preserves the relevant turn.
- Give tool activity and handoffs their own rows. Keep long results and reasoning collapsible. Label sender, recipient, tool, status and source turn. Distinguish an actually empty handoff from a skipped, pending or failed one. Show streaming, waiting, compacting, completed, failed, stopped, resumed and superseded attempts as appropriate. Separate the selected path from historical attempts.
- Show what is currently retained, summarized, omitted or historical only. For a request-specific “sent” indication use the saved request and existing thinking visibility rules. Label next-request estimates as estimates. Do not expose hidden reasoning, signatures, encrypted payloads or unrecorded text. Where a legacy run lacks evidence, show what is unavailable.
- Provide links to the stage's request, summary request, summary details and original story version. The browser has no composer or operations that mutate the story, rerun stages or edit summaries. Opening it never launches an agent or a paid context calculation.
- Page and virtualize the history, load heavy details on expansion, and support direct links to a run, event or compaction after reload. Reuse existing rollout steps and live events. Keep pending updates keyed by agent, attempt and event, including parallel and manually triggered background runs.

## 7. Implementation plan [P]

### A. Agent identity, history and isolation

- Start from [workflow stages](../packages/shared/src/docs/workflow.ts), [blocking execution](../packages/server/src/chat/ContextGenerator.ts), [background execution](../packages/server/src/chat/SidecarRunner.ts) and [stage rollout records](../packages/server/src/db/thinkingPreservation.ts). Persist enough provenance to resolve historical stage identities and attempts without consulting today's workflow definition. Verify both combined and standalone transcripts survive restart, split swipes and manual sidecar reruns.
- Extend the existing path and audience reads with explicit agent identity. Include it in history checkpoints, summary inputs and parents, coverage, jobs, backfill, failures, maintenance, provider records, conversion, reminder selection, cache keys and invalidation. An omitted legacy selector resolves to the safe ordinary scope. An unrestricted query must never power a model or a single-agent list.
- Have the server enumerate available agents, including historical ones, with lightweight status and effective policy. Page events by stable position within a selected branch and agent. Include event ID, source version, stage attempt, request reference when known, ordering, status and coverage. Pin the selection revision on reads so a swipe between pages forces a refresh at the reader's anchor. Fetch full tool payloads only on demand.
- Restrict model-facing search, drill-down, expansion handles and summary tools to the executing agent and permitted viewer, even for an explicitly supplied ID. Authorize every browser read against the owner, chat and path. The user's ability to inspect all stages never grants one stage access to another.
- Preserve existing ordinary summaries, imports and Workshops. Resolve the initial layer through the per-turn history reader. Reuse eligible summaries by revision reference. Reuse legacy private records only when persistent continuity, identity, visibility and lineage are provable. Mark ambiguous records inspectable with limited provenance and exclude them from automatic replay. Apply existing estimates and spending controls if the inherited context needs additional compaction.
- Keep database reads and writes in the existing workers. Add typed operations in [ops.ts](../packages/server/src/db/ops.ts). Validate the pinned inputs and commit each result, lineage and job transition atomically. Keep provider calls and other non-database work outside transactions.

### B. Planning, execution and recovery

- Use the same ordered inputs for preview, costing, assembly, summary generation and browser coverage. Add scope to [planning](../packages/server/src/db/lcmPlanning.ts), [layer selection](../packages/server/src/db/lcmLayer.ts), native predecessor checks and job deduplication. Reuse the current queue, usage attribution and budget controls. Keep the existing LCM hierarchy, revision and retry mechanisms.
- A fork can reuse a valid prefix until its inputs diverge. Recheck the selected path, version, amendment, stage attempt, handoff and summary revisions at completion. Suppress stale completions after edits, swipes, resets, cancellation or late sidecar replacement. Preserve valid sibling branches. A changed private result affects its own dependants and any actually changed downstream inputs. It cannot invalidate unrelated agents solely through a shared turn number.
- Recover interrupted runs from the last committed checkpoint. Ensure inline, planned and in-run work cannot apply overlapping replacements twice. Attribute compaction requests and costs to the agent that incurred them. Verify no unrelated history checkpoint moves.

### C. User surfaces

- Expose agent-aware state, counts, settings, edits, coverage, preview and live status through existing chat APIs. Extend [the sidebar](../packages/client/src/features/chat/SummaryPanel.tsx), [timeline tabs](../packages/client/src/features/chat/SummaryTabs.tsx), [coverage rail](../packages/client/src/features/chat/CoverageRail.tsx) and [recursive expansion](../packages/client/src/features/chat/TimelineSummary.tsx). Use the existing slot tabs' visual treatment with agent identities.
- Add the browser route, paged event reads, live follow, attempt selection and cross-links. Reuse the timeline's virtualized navigation, the workbench's open-beside behaviour and the existing [stage display](../packages/client/src/features/chat/agent/Steps.tsx). Both the browser and the story controls are required for completion.

## 8. Acceptance checks [P]

Use synthetic stories and recorded synthetic provider responses. Exercise the following with targeted tests.

| Scenario | Required observation |
|---|---|
| Enable Researcher after message 100 with room to spare | Same summary revisions through 80 and verbatim messages 81–100 as per-turn. No replay of earlier tools, duplicate summaries, backfill jobs or summary calls. |
| Same activation with a smaller window | Count inherited text and stage overhead. Compact only as needed for this agent. The chat's coverage and other agents' budgets stay unchanged. |
| Later shared coverage and private condensation | Reuse an eligible 81–100 summary when due. Reject a prose-only 81–110 summary across private work. Condense shared and private children together, then expand to the correct originals. Editing an inherited child in Researcher leaves the chat's revision unchanged. |
| Persistent, then per-turn, then persistent again | Resume valid earlier persistent work and the intervening story. No private replay of the per-turn interval. The browser distinguishes all three periods. |
| Same model and preset slots, very different tool volumes | Researcher compacts twice while Writer remains verbatim. Writer's assembled prefix, thinking, cache and history start remain unchanged. Writer later compacts without advancing Researcher. |
| Distinct private sentinel strings and one explicit handoff | Each L1 and condensation retains its own relevant work. Only the addressed brief crosses agents. Search, expansion by ID, native conversion and per-turn prompts respect that boundary. |
| Auto inherited across different models, thinking modes and window sizes | Each stage shows the correct method, effective thresholds and reserve. Change Main, override one agent, restore inheritance, then switch model and switch back. |
| Huge tool run with two compactions, interrupt and resume | Exact coverage through the last complete exchange. No gap, duplicated result, repeated side effect or premature story substitution. Oversized indivisible input produces an actionable stage error. |
| Parallel prep, downstream and late manual background rerun | Browser order matches each stage's actual inputs. A replaced attempt with identical story prose invalidates affected summaries. A stale completion cannot win. |
| Fork, edit, hide, insert, split swipe, character absence and thread join | Reuse only valid accessible prefixes. No leak through another viewer, old artifact, converted summary or sibling branch. |
| LCM disabled, failed job, unavailable model, incompatible native artifact | Accurate stage status, visible omission or recovery, unaffected independent stages and preserved originals. |
| Message 24 in the worked example | Switch agents in both modes, expand recursively, edit a scoped summary, follow rail and divider links, open beside and reload. Keep reading position, original all-stage rollouts and independent pane selections. |
| Live browser on desktop and phone | Open mid-call, scroll away, reconnect, follow new work, inspect an earlier attempt and return to the same story turn. No duplicate events, accidental sends or unbounded transcript loads. |
| Existing chats and workflow changes | Plain RP and Workshops retain their current behaviour. Old histories remain accessible. Renaming a stage preserves identity. Copying a workflow or reusing a slug cannot inherit another agent's private work. |
