# Inline JavaScript and programmatic tool calls

**Status — In progress, 2026-12-22.** [Architecture](../ARCHITECTURE.md) describes the implemented parts. Build this before maps, encounter tools or changes to workflow scheduling.

- The §2 synthetic GM → Writer example runs in Off, Mixed and Only on four provider formats. For the hit, Mixed and Only each use two GM requests and one plain Writer request. See Architecture for the batched and sequential direct baselines.
- The callable catalog, paged help, math and geometry libraries, and prompt builders in §4 are implemented. Each run freezes them, and the session runs from what was frozen. Only uses its compact guidance during assembly, compaction and Resume. The §3 provider offers and load points are implemented. After compaction, only a short record of each necessary script load remains beside the summary. In paired live sessions with a scripted provider, Mixed added an estimated 150–190 input tokens across six configurations. The plain Writer request was byte-identical to Off.
- Structured tool results and script projection in §§4 and 6 are implemented. Paged results include `next` with continuation arguments where applicable. Scripts can page through a selected run or summary and read structured MCP results alongside text. Image handles last for one script. The host recovers selected images. Live sessions check access to each one, and to the file it was read from, when it is first shown and each time its result is given again, also from a receipt. An image that may not be seen any more is told apart from one that couldn't be loaded.
- The disposable QuickJS runtime, host bridge, readiness check, operator limits and memory accounting in §5 are implemented. The stack is 512 KiB on Linux and 192 KiB on Windows. Agents use it behind the development flag. `npm run measure:javascript` repeats the §5 sizing cases with the libraries, concurrent and queued scripts, cancellation and release, in a checkout or a production image. [Architecture](../ARCHITECTURE.md) has the results. Only Linux x64 has been measured.
- Direct and dispatched calls use the shared executor in §6. Nested callers can use its ordering, approval, cancellation and recording hooks. The `run_js` host connects these hooks to the runtime and journal. Replies, stages, Workshops, subagents and forks run Mixed and Only through it behind the development flag, with live permission checks and MCP secrets kept out of the record. Scripts share memory admission with the subagents they wait for. Resume uses the journal to recover background work and messages.
- The §3 account, Workshop and stage settings, import suggestions and shared resolver are implemented behind a development flag. Existing chats default to Off. The account default lives in Settings → Assistant tools → JavaScript. Run planners record the mode and its source, including pending stages on rerun. For Mixed and Only they also freeze the wire offer, callable catalog, loading plan and accessible function revisions (§§3, 7, 9), for replies, stages, background stages, Workshops, subagents and forks, and Resume reads them back. Resume refuses a plan that lost a part or whose parts disagree, before it sends anything. Planners and settings check runtime readiness. Explicit choices show a setup error when unavailable, and inherited choices retain direct calls. The session sends the frozen offer. Preview integration is pending.
- The Request Inspector shows each run's or stage's frozen mode, source, callable names, native controls and the definitions sent by attempt (§§3, 7). Its records now come from the planners, so callable tools and functions show for each run that started with JavaScript. A record without a plan reads as not recorded. Context preview is pending.
- The §7 journal, receipt reconciliation and script grouping for Resume, swipes and Undo are implemented. Workflow handoffs read only selected results, rolls and recorded changes for their recipients. The journal can also record bounded logs, scratch activity and exact function revisions for Steps. Steps shows script source, ordered tool calls, questions, changes and results, and has sections for logs, the exact functions run and scratch. Live sessions record script logs and scratch activity through the `run_js` host, and an edited `run_js` step runs again. Steps also records each function revision used.
- The §8 scratch store and runtime bridge are implemented. The synthetic two-script comparison over 200 records used one search with scratch and two without. Filtering in JavaScript kept the full results out of both prompts. The provider was scripted, so this does not measure whether models choose to use scratch. The server tracks each actor’s scratch and clears it when access shrinks. Steps can show what a live store keeps, to a viewer who may read the reply. The `run_js` host publishes changes after the result is recorded and tells the model about resets. Each agent run with JavaScript has its own store, and a Resume starts with an empty one.
- Branch-local functions, versioned library entries, pinned attachments, history, revocation and purge in §9 are implemented. The Functions panel is mounted behind the development flag: beside each stage's and a Workshop's Tool calls, and as the library in Settings → Assistant tools. The Workshop capability list has the function library's row, for the branch shown, while that branch uses JavaScript. Its Test section runs a function for the user against fixtures: calling a tool without a result through `tools` ends the test, whatever name the code finds it by. A copy of `tools` has only the tools with results. Live sessions offer authoring tools to scripts. The runtime's `fn`, with a separate realm for each use, and the validator are implemented. Where scripts can run, the server checks every new body before saving it; elsewhere it refuses new bodies. The table for each subsequent script can be rebuilt from the run’s own changes, including across child follow-ups and Resume. `run_js` checks each use against storage, records it in the journal and makes no call whose function has ended. Each live script sees the run’s current table.

**[D]** records owner decisions. **[P]** is a proposed implementation, including example names, limits and defaults. **[O]** identifies choices that remain open. Section status applies to its contents unless marked otherwise.

## 1. What the user gets [D]

- An agent can submit JavaScript inline, call its available tools as functions, including MCP tools, use one result to decide the next call, and return selected information. There is no model request between those calls.
- Offer a JavaScript-only mode for work. Keep controls such as `send_message` and `finish_stage` native for streaming and reliability.
- Set this per workflow stage and per Workshop, with an inherited default. A DM can use JavaScript while a Writer still produces prose in one request.
- Make the capability usable on its own. Later mapmaking should be able to use it without a second execution mechanism.
- Default new Workshops and tool-using workflow stages in new chats to Direct + JavaScript (Mixed), provided its extra prompt cost stays small. Existing chats keep their behavior.
- RP agents can create, edit and use campaign functions without separate permissions or per-operation prompts. Share functions across agents in the campaign by default. Keep the list manageable as it grows.
- Use the existing RP opt-in for MCP. Calling a configured tool through JavaScript or a saved function adds no approval step.
- Try explicit scratch storage for data that needs to survive between calls in one run. Keep ordinary JavaScript locals fresh per invocation.
- Include computational libraries beyond standard JavaScript. An agent must be able to find the available operations and learn how to call them without guessing names or trying actions.

**[P]** Support reusable functions written by the agent, user or Workshop. Keep stage activation, persistent subagent design, map rendering, campaign state APIs and edits to model history separate. This does not require the proposed [story filesystem](AGENTIC-RP.md#7-future-exploration--causal-bubblewrap-sandbox-filesystem-p).

## 2. First end-to-end example [P]

A user picks JavaScript only for the GM, binds a compendium MCP server and gives the GM dice access. The GM gets a compact index. In this synthetic fixture the two server tools have the exposed names below. One `run_js` call contains this entire body.

```js
const hits = await tools.compendium_search({ query: "chapel guard" })
const guard = hits.data.matches.find(m => m.room === "chapel")
if (!guard) return { found: false }
const stat = (await tools.compendium_get({ id: guard.id })).data
const hit = (await tools.roll_dice({ expression: "1d20+4", reason: "Guard attack" })).data
if (hit.total < stat.targetAC) return { hit: false }
const damage = (await tools.roll_dice({ expression: stat.damage, reason: "Guard damage" })).data
return { hit: true, damage: damage.total }
```

With a hit, the user sees one expandable JavaScript step containing two MCP calls and two rolls. The DM receives one tool result, e.g. `{"hit":true,"damage":5}`, then calls the regular `finish_stage`. The Writer receives the brief and the configured automatic roll summaries. Neither compendium response travels to the Writer. The configured RP tools run without approval prompts. A miss never calls the damage tool.

With the compact signatures in §4 already visible, the budget for the successful path with no other work is two GM requests and one Writer request. Compare against a direct-tool run where the model needs each preceding result. Independent direct calls can already be batched. The wins here are dependent calls, filtering large results and reusing code.

## 3. Settings and effective offer [P]

Add one shared `JavaScriptMode = "off" | "mixed" | "only"`. Absence means inherit. An explicit Off overrides an enabled default. The release default for new agentic chats is Mixed subject to the prompt budget below. An explicit account choice wins over the release default. Do not edit old workflow revisions, prompts, tool lists or saved runs.

Give pre-feature chats a compatibility value of Off at rollout, including existing Workshops. Forking or swiping preserves that choice. A new chat using the same workflow can inherit Mixed. Resolve explicit stage or Workshop choices first, then the chat's compatibility value if present, then the account default. Provide “Follow account default” to clear the compatibility value for that chat. Show its source. New inherited chats follow later account changes. Test an existing and a new chat sharing one workflow.

**Prompt budget.** In Mixed reuse the direct tool definitions and discovery already paid for. Add just the runtime definition and compact usage guidance, with a proposed target of at most 256 extra input tokens for the complete request relative to Off. Measure paired requests at JS3. If a provider misses the target, trim the offer before defaulting that path to Mixed. Keep explicit choices available. This is a release check, never a per-turn switch that would invalidate the cache.

| UI | Value and persistence |
|---|---|
| Settings → Agents → JavaScript | Account default for tool-using agents, stored in generation defaults |
| Workflow editor → stage → Tool calls | Inherit (show effective value), Off, Direct + JavaScript, JavaScript only. Optional `WorkflowStage.javaScript` in the revisioned workflow document |
| Workshop → Model access → Tool calls | Same choices, persisted on the Workshop branch. Reset clears the override |
| Context preview and Request Inspector | Effective mode, source, callable names, native controls, actual provider definitions and token estimate |

Use the same resolver for preview, execution, background stages and reruns. Apply the default to agentic runs only. Never convert plain chat, an inherited zero-tool prose Writer, summaries or decision calls into tool runs. An explicit stage opt-in can enable computation alone. A JS-only computation stage with an empty work catalog still receives the runtime and its usual native ending. Show that this changes a plain Reply to a tool run, including any prefill consequences. Existing output contracts still apply. A child inherits the effective mode with its own restricted offer. A fork that shares the parent's wire prefix still checks the child's actual tools.

Treat imported workflows as data. Use the local default until the user explicitly adopts an imported mode in workflow settings. Importing never runs code, installs functions or changes grants. Agentic RP with JavaScript includes local function authoring automatically. No first-use prompt during play. If the administrator disabled the runtime or a build lacks it, inherited new runs retain direct calls with the reason visible in setup. An explicit JS mode reports an actionable setup error before inference. Resume never silently changes interfaces.

| Mode | Work tools sent to the provider | Available inside JS |
|---|---|---|
| Off | Today's direct, native loading or dispatcher offer | None |
| Direct + JavaScript | Today's offer plus immediate `run_js` | Same permitted work tools, including deferred ones |
| JavaScript only | `run_js` alone | Same permitted work tools, including discovery, skills and MCP |

In every mode keep the run's actual control set unchanged. Native controls include `send_message`, `no_reply`, `finish_stage`, legacy phase endings on Resume and the Workshop user-question control `ask_user` where offered. Preserve free-text endings, pass, nudges, mailbox checks and terminal ordering. A script cannot invoke controls, `call_tool`, itself, or a provider transport. Agent management tools are work tools and retain the same child budgets and lifetime rules. Never hide a work tool in Only until its call path works through JS.

Freeze two things separately at run start. The **callable catalog** holds real definitions, identities, loading policy and permissions to check. The **wire offer** is what the provider sees. In Only, omit direct work definitions, native deferred declarations, dispatcher, redundant tool prompts and examples of direct work calls. Reject a fabricated direct work call before execution, even if its name is in the catalog. In Mixed keep existing tool loading. The connection's tool-loading preference still applies to direct calls. Do not overload that setting with JavaScript mode.

## 4. Model-facing interface [P]

One reserved tool `run_js({code: string})`. Evaluate as the body of a strict async function. Top-level `await`, loops, destructuring, functions, `Promise.all` and explicit `return` work. No implicit last-expression result. A fresh environment per invocation, even within one model response. No hidden persistent globals. See §8 for temporary data across calls and §9 for named reusable functions.

In Mixed add the following `run_js` definition to the existing tool list. Keep the new authoring tools discoverable through the catalog without sending their full schemas up front. Omit references to unavailable namespaces, including `fn` before JS4.

> Run an async JS body. Use await tools.name(args) for enabled tools, await fn.name(args) for saved functions and lib for math and geometry. Tools return {text,data?,images?,callId}. Return what you need. For exact signatures and examples use return catalog.help("query"). List groups with catalog.groups(). Fresh locals each call.

In Only, add the native ending instructions and compact index below. Use the same catalog in both modes.

- `tools` is a frozen, null-prototype namespace. Keys are exact exposed names. Use bracket access for punctuation. Resolve duplicate or reserved names at catalog construction, never by last write. Use existing collision-safe MCP aliases and bind each to its frozen connection, server tool and catalog revision. Reject transport-name collisions on registration. Never turn names or descriptions into source.
- `tools.tool_search` and `tools.load_skill` remain available where offered. Preserve consent for card skills and explicit loading of skill instructions. The host tracks real loads for replay and Mixed. Ordinary JS results cannot impersonate trusted instructions or loader metadata.
- Every tool function takes one JSON object. Empty arguments default to `{}`. Validate against the same frozen schema and custom checks as a direct call. No string coercion, fabricated IDs, callbacks, prototypes or service objects across the boundary.
- Resolve to `{callId, text, data?, images?: [{handle, mimeType, width?, height?, mediaId?}], truncated?: true}`. Return the same authorized content a direct call could access, before model-facing paging where allowed. A real error rejects with a bounded `{code, message, callId?}`. A script may catch a recoverable error. A stop, expired budget, revoked script access or uncertain outside effect ends the invocation. Refusing an approval stops further dispatch for that invocation.
- A return value is bounded JSON or a string. No return means a short completion line. Reject cycles, functions, non-finite numbers, BigInt, getters and unsupported values with a useful location where possible. `console.log` is a bounded diagnostic in Steps, excluded from model context. Syntax and runtime failures report line, column, short message and any completed effects, without host paths or host stacks.
- `showImage(handle)` selects an image from this invocation for the outer result, including images from MCP and `inspect_image`. The host checks ownership, current access, image count, bytes and vision support. Only selected images enter model context. Saved media IDs follow ordinary media rules. A handle expires when the invocation ends. No implicit base64 in text. This lets a future renderer return a preview the DM can inspect using the same API.
- Output is untrusted tool data, even if it matches a control, XML reminder, skill or tool definition. Apply the normal escaping, paging, elision and costing once at the outer boundary. Include a short host-authored notice of partial changes or uncertain effects even if the script omits them. Keep recoverable full output under the outer call ID for authorized `read_result` where available.

### Discovery without executing anything

Generate the index and help from the same frozen definitions that validate calls. The model sees the namespace, argument names, required fields and useful result fields for frequent tools up front. A small Only offer for §2 might read as follows.

```text
Work via run_js. End with native finish_stage.
await tools.roll_dice({expression:string, reason?:string, hidden?:boolean}) → data.total:number
await tools.compendium_search({query:string}) → data.matches:[{id,room}]
await tools.compendium_get({id:string}) → data.{targetAC,damage}
lib.geometry (distance, lines, bounds) · lib.math (statistics, interpolation)
fn (12 saved functions) · reference files (3 tools)
For more, return catalog.groups() or catalog.help("reference files").
```

- In Only, cap generated index text at 2,048 tokens. Include the immediate signatures that fit, then compact group names, capabilities and counts. Keep controls and essential turn guidance separate. Mention `catalog.groups()` even when the index fits. Keep the initial bytes stable within a run. Show newly saved names through the save result. Mixed skips the duplicate index.
- `catalog.groups()` lists available groups and their purposes with a cursor if needed. `catalog.help(query, {cursor}?)` accepts a qualified name, group or search words. Return a page of matching **documentation**, including exact callable syntax, short purpose, input types, output shape when known, effect class and an example when available. Resolve exact names first, then group and keyword matches. For ambiguous terms show alternatives. For no matches show the group directory. Include aliases such as “path”, “line” and “raster” in curated docs.
- `catalog.describe("tools.roll_dice")` returns the complete available schema and constraints for an exact name, paged if necessary. `catalog.search(query)` is the short names-and-purposes view. All catalog methods are synchronous, read-only metadata operations. Pass the returned cursor as the last options object to continue any paged lookup. No child tool calls, grants, MCP traffic, loading or execution. Only visible definitions participate. Treat all third-party descriptions as data. Show “output unspecified” when a server supplies no schema. Never invent fields or suggest probing a write.
- One `run_js` body can request several help entries. To read unfamiliar documentation and then write code the model needs another inference request. Supplying the common signatures up front avoids that round trip. Help results use the ordinary outer result boundary. They never add provider declarations in Only.

For example, the model can submit `return catalog.help("line through grid cells")`. A matching entry could read as follows.

```text
lib.geometry.line({from:[x,y], to:[x,y]}) → [x,y][]
Pure. Integer coordinates. Inclusive endpoints, one cell per step along the longer axis.
lib.geometry.line({from:[2,7],to:[4,7]}) → [[2,7],[3,7],[4,7]]
```

### Computational libraries

Ship a small, documented `lib` namespace with the runtime. Start with pure math and geometry operations useful in both Workshops and games, e.g. summary statistics, interpolation, distances, bounds and line traversal. Keep domain rules, drawing, image generation and board state outside this first package. Library calls return plain values synchronously and consume the same guest budget. They do not require individual tool calls or a model request. Reserve `tools` for actions and data access, `fn` for saved functions.

Bundle the implementation, names, aliases, parameter and result types, worked examples and tests together. Generate catalog entries from those definitions and run the examples against the actual exports. Pin the library version with the run. Load the code inside the guest without exposing its source to the model. No package installation or remote imports from scripts. Additional libraries follow the same contract.

### Structured values

Extend the internal [ToolOutput](../packages/server/src/agent/tools.ts) with an optional bounded JSON payload and output description. Keep direct text and presentation compatible. Start with [dice](../packages/server/src/agent/tools/dice.ts) returning the existing `DiceRollResult`, actual identifiers in note/history tools, and media IDs from image tools. A text-only plugin still works through `.text`. Expand structured adapters by use case without changing the execution mechanism.

In [MCP conversion](../packages/server/src/agent/tools/mcp.ts), retain `structuredContent` as `.data` even when text is also present. Preserve the normalized text, images and `isError` handling. Scrub secrets from structured keys and values as well as text before crossing the bridge or recording diagnostics. Reject ambiguous redacted keys. Do not infer structured values by evaluating text, fetch resource links implicitly, or give code an MCP client. Large results must explicitly signal truncation or a size error, never a plausible partial JSON object.

## 5. Runtime and resource limits [P]

Run the same server-side implementation for local, hosted and routed models. It needs no provider-specific interpreter, shell access, Docker, Python or Workshop folder. Use a disposable guest runtime in a killable helper process. The application owns the tool executor. Deliver source, catalog data and individual replies through a narrow, size-checked protocol. Treat all guest messages as untrusted. Bind identity, rollout, actor, stage and tool-call IDs on the host.

First candidate for the implementation spike is [QuickJS compiled to WebAssembly](https://github.com/justjake/quickjs-emscripten). Test a synchronous WASM build with guest promises, a host-driven pending-job loop and async messages to the executor. Resolve or reject a guest promise on each result, drain runnable jobs with an interrupt budget, then wait for the next event. A pending promise without runnable jobs or outstanding host calls is a script error. Dispose all handles and the guest after each invocation. Never execute agent source in the app's JS realm or rely on [Node's vm module](https://nodejs.org/api/vm.html) for isolation.

- Separate guest memory and stack. No Node objects, process environment, inherited application descriptors, filesystem, network, shell, module loader, WASI, timers, dynamic source compilation or native bindings exposed to the guest. Keep the helper's environment minimal. Enforce these restrictions at the runtime boundary, independent of what names appear in source. Disable guest string compilation after installing the host-approved entry point and frozen stored bodies. Test indirect constructors and module resolution as well as direct calls. Test actual isolation and teardown on each supported distribution. Disable JS on an unsupported runtime. No fallback to host evaluation.
- The guest can only request calls and exchange bounded data. Host-provided wrappers are fixed code. Copy values over a validated data protocol with depth, node and byte limits before allocation or deserialization on the host. A compromised guest cannot choose identities, approve calls, open paths or mint media handles. No execution of returned text, imported documents, cards or MCP results as source.
- Within a rollout only a fully assembled, schema-checked model tool call can start execution. Never evaluate streaming deltas, previews, imported history, display text, tool outputs or partial repairs. An explicit editor test runs only against fixture tools.
- Proposed starting limits for a self-hosted installation are **256 MiB guest heap**, 2 MiB guest stack and 15 s cumulative active execution per invocation. Use a 60 s elapsed watchdog excluding host-tool and user waits. Make memory, active time and concurrency configurable by the operator. Allow memory to grow on demand. Cap concurrent helpers against an explicit server memory budget, including measured process and WASM overhead. Queue excess work with cancellation. Enforce an independent host watchdog and helper memory ceiling even for a single user.
- Size model output separately from computation. Start with 256 KiB source, 256 child calls, 8 concurrent eligible reads, 32 MiB total bridge result bytes excluding opaque media, 64 KiB serialized return and 8 KiB diagnostics. Retain the existing smaller limits of individual tools, provider output, paging, model context and account quotas. A script should be able to work on a large data set and return only a few lines.
- Charge the outer call as one script. Charge **each** child in all applicable execution, approval, effect, bytes, provider, external cost and subagent budgets. Functions share the invocation budget. Existing tool timeouts still run during host waits. Stop propagates immediately to the helper, pending permissions and children. Abandoned promises cannot start work after exit. Reject an invocation ending with floating calls, cancel outstanding work and report anything that may already have happened.

**Sizing evidence, 2026-12-22.** A synthetic probe with `quickjs-emscripten` 0.32.0 used a fresh context per case and set the guest memory limit before evaluation. Building 512 × 512 plain tile objects with `x, y, terrain, cost, blocked` used about 26 MiB as reported by the runtime. Allocating a `Uint8ClampedArray(4096 ** 2 * 4)`, filling it and copying it with `slice()` failed on the initial allocation under 32 MiB and completed at 256 MiB with about 128 MiB of guest data. This illustrates scratch space for two RGBA images. The probe did not test a renderer or a production sandbox. Architecture ("Agent JavaScript runtime") has the later measurements of the whole helper, concurrent runs and bridge serialization.

The [Claude Code interface](https://code.claude.com/docs/en/code-mode) and [programmatic tool calling](https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling) illustrate the execution pattern. Dreamspan owns its runtime and applies its own policy at every call.

## 6. One executor for both paths [P]

Factor the actual call path out of [session.ts](../packages/server/src/agent/session.ts) before adding JS. Keep [dispatcher.ts](../packages/server/src/agent/dispatcher.ts) as a wire adapter. Direct, dispatched and script calls share one executor. An inner call must never jump straight to `RolloutTool.execute`.

1. Resolve the real tool from the run's frozen catalog intersected with this actor's executable tools. Apply the same stage, subagent, viewer, history, note audience, story position, side-chat and image model restrictions. Check current availability and permissions before every dispatch and after waiting for consent. A frozen definition is no grant. No newly bound tool joins a running script.
2. Enforce argument validation, effect admission, capability checks, snapshots, live workflow MCP bindings, server allowlists and approval descriptions as for a direct call. Unknown, hidden and revoked tools have the same unavailable result. The host can narrow access mid-script. Tool names from script data confer no authority.
3. In a Workshop with Ask first, pause on the real action with its computed arguments and normal approval target. Show the parent script and current function as expandable context. Approval does not cover subsequent unrelated actions. Retain normal Workshop standing choices. Workshop commands still use their command sandbox. An RP script has no Workshop capabilities.
4. Record intent before dispatch and attach normal effects, undo information and the sanitized result to the child (§7). Return only public tool output to JS. Preserve progress, warnings, image provenance and load points outside the guest. Do not send a model message per child.
5. The outer call is a scheduling barrier. It never holds the chat-state mutex, preparation semaphore, database transaction or parallel-read permit while waiting for a child. Serialize calls in issue order except consecutive independently marked reads, which may overlap under the existing [parallel read rules](../packages/server/src/agent/parallelReads.ts). A write, permission question or non-independent action waits for earlier calls and blocks later ones. Keep deterministic issue order in Steps. Failures do not roll back earlier actions. Report completed, refused, failed and unknown outcomes separately.

**RP uses the existing tool settings.** Apply the same automatic allow/off checks as a direct story call, including [live MCP restrictions](../packages/server/src/agent/approvals.ts). A disabled tool fails immediately. Show the server and redacted arguments in Steps. Preserve the existing recovery path for an interrupted external action with an uncertain outcome.

The executor must also run the existing agent-loop bookkeeping for inner calls, including irreversible-effect retry guards, quota updates, refusal accounting, tool result recovery, child ownership, mailbox delivery and Changes. A nested action cannot disappear because the outer script returned an empty string. Preserve ordinary long-running job handles only when the underlying tool normally supports them.

## 7. Persistence, Resume and edits [P]

Store a parent script execution and ordered child journal alongside the rollout. Keep the provider transcript valid with **one** `run_js` call and its one result. Never invent provider tool calls or splice child records into the signed prefix. Model-visible history includes the submitted code and selected result, so inline code still costs tokens. Stored bodies and intermediate results stay out of subsequent requests unless explicitly retrieved.

| Record | Minimum durable fields |
|---|---|
| Run snapshot | mode, API version, actual wire offer, callable catalog and loading plan, accessible function revisions |
| Script | owner, rollout, stage scope, outer call ID, source reference, status, timestamps, returned result or failure, selected media and resource counters |
| Child | script FK, ordinal, unique internal call ID, canonical tool, validated args or protected reference, status, approval/receipt/effect references, authorized output reference, errors and timing |
| Function use | script FK, exact immutable revision, invocation order and child range or parent frame ID |

Use the [call identity](../packages/server/src/agent/callIdentity.ts) and stage receipt rules. Give children a distinct internal identity domain. Reject provider IDs in any newly reserved namespace before any dispatch, without reinterpreting legacy transcripts. Enforce uniqueness on scoped outer ID per rollout and on (script, ordinal). Persist generated child IDs before use and scope them exactly once. Never infer parentage by splitting an arbitrary string. Include owner checks on every query. Add operations to [db/ops.ts](../packages/server/src/db/ops.ts) and the corresponding workers. Keep execution and non-database work outside transactions. Use existing retention, redaction, media reachability and rollout deletion rules.

**State machine.** Record the outer invocation before starting the helper. Record a child's intent before any effect, then its execution status and outcome. Where a state write already creates a receipt atomically, reconcile against that receipt after interruption. Journal read results that matter to the game, especially dice, even though `roll_dice` currently has effect class `read`. Bound retained results, deduplicate large payloads and store the exact final outer result before acknowledging it.

| Interruption | Resume behavior |
|---|---|
| Approval awaiting an answer in a live process | Reconnect to the same approval, settle once and resume the same guest promise |
| Completed parent, transcript result missing | Replay its recorded outer result and effects without rerunning JS |
| Helper lost with no child ever issued | Restart the frozen source once within remaining budgets if still authorized |
| Any child issued, no completed parent | Reconcile receipts, cancel unsent work and close the script with an interruption result listing completed changes, rolls and remaining uncertainty. Continue the model from that result. Never replay the entire script automatically |
| MCP or external send without conclusive receipt | Surface “may have happened”, retain the existing reconciliation or explicit retry path and block automatic repeat of the uncertain action |

This policy avoids serializing a live VM or replaying arbitrary control flow. A fresh call represents new work. A lost approval cannot become permission. A journal entry alone cannot establish that an external service acted exactly once.

- Expand outer call IDs to the child IDs using the journal for [stage Resume](../packages/server/src/agent/stageResume.ts), [SplitSwipe](../packages/server/src/api/chats.ts), step edits, deletion, retry, undo and cloning. Keep or drop the entire script with its stage. Preserve links when IDs are remapped. An edit reruns from the outer step in a new version subject to existing irreversible-action checks. Child rows are inspectable, never individually editable history.
- When the session answers a dangling `run_js` call from its receipt, use `recoverScriptResult` ([recordedResult.ts](../packages/server/src/agent/javascript/recordedResult.ts)) with the run's own rollout, the stage's receipt scope and the raw outer call ID. Its access check is the host's `imageAllowed`, refusing a tool that has left the run. For an MCP image, check that the server and tool are still on. Quote its text with its frame wherever the receipt's text is used now, and add one image part per image.
- Rewrite keeping upstream preserves the GM script, rolls and branch changes. A full swipe starts from the parent state. Branch changes, including function definitions, never leak sideways. External MCP writes keep their real non-reversible status.
- [Workflow handoffs](../packages/server/src/agent/workflowEngine.ts) currently collect calls from transcript messages. Include authorized child roll and state records in the automatic summary exactly once in issue order. Keep hidden-roll labels and recipient checks. `include_call_ids` can select an outer result or an authorized child by its recorded ID. No implicit forwarding of other results, function source, code or logs. For function saves and other large mutations, generate a concise host summary from the operation and revision ID. Give the agent a way to obtain child IDs via `result.callId`. Avoid duplicate roll summaries on explicit selection and transcript reconstruction.
- [Steps](../packages/client/src/features/chat/agent/Steps.tsx) show a collapsible parent with a short result, counts and duration. Expand for source, function revisions, ordered native child cards, approvals, images and partial failures. Apply existing spoiler filtering to source, results and child records as a group. Keep raw wire requests separate in Inspector. Exclude journal payloads from normal browsing, LCM, token budgets and persistent-agent replay unless they actually entered model context. Refresh running views across devices.

## 8. Temporary work across calls [P]

Distinguish three lifetimes.

| What the agent writes | Lifetime | Use |
|---|---|---|
| `const rows = …` or `function score(row) { … }` | One `run_js` body | Ordinary local variable or helper, including closures |
| `scratch.set("rows", rows)` | One live stage run or Workshop rollout | Hold intermediate data while the model considers a result |
| `await fn.check({target: 14})` | Saved revision on this branch, callable across turns | Reuse an authored function without re-emitting its body |

**Scratch experiment.** Give each call a fresh interpreter and let the agent explicitly keep selected JSON data in a store managed by the host. Announce `scratch.set/get/keys/delete` with one example in the runtime description when available. Store copies, never live objects, handles, functions, capabilities or closures. Keep keys local to one actor and execution. Publish changes only after successful script completion. Report missing keys explicitly. Start with 16 MiB total, charged to the runtime budget. Clear on run end, Stop, Resume, step edit, permission reduction or process loss. Signal a reset to the model. Never share values with sibling stages, child agents or swipes. Do not rely on scratch to preserve a roll or committed change.

**Observability.** In Steps, show which keys the invocation read, added, replaced or deleted, with serialized sizes. Distinguish committed changes from discarded writes. Allow inspection of current values on demand while the run is live, under the same viewer and spoiler rules as the parent step. Once cleared, show the reset reason and retain only bounded step metadata. Never copy the store into model history or restore it from an Inspector view.

In one example a compendium search returns 200 records. The DM keeps the rows, returns three candidate titles for consideration and selects one in the next script using its stored details. This can save a repeated search or fetch and avoid copying 200 records through the prompt. If the selection is algorithmic, one script already suffices. Measure repeated reads, tokens, stale or missing keys and unaided completion over multiple model runs. Use these measurements to evaluate the experiment independently of JS1–JS4.

### Example of bounded computation

For a future mapmaker, one script can generate coordinates, check them and keep only exceptions. This example needs neither a board nor external tools.

```js
const pillars = [5, 10].flatMap(x => [5, 9].map(y => ({ x, y })))
const path = Array.from({ length: 12 }, (_, i) => ({ x: i + 2, y: 7 }))
const blocked = path.filter(p => pillars.some(q => q.x === p.x && q.y === p.y))
return { clear: !blocked.length, blockers: blocked }
```

Expect `{"clear":true,"blockers":[]}`. When a real drawing tool exists the same script can pass the computed geometry directly to it, then call `showImage` on its preview. A vision-capable agent sees that preview in the same rollout. Avoid a special map interpreter or a mandatory vision handoff.

## 9. Stored functions [P]

A stored function is a named async body with a short description, one JSON input schema and optionally a result schema. Its only additional local is `args`. It can call the same `tools` and other installed functions through `fn`. It has no closure over its author's variables, approvals, credentials, data or capabilities. Store code separately from campaign data. All durable changes go through authorized tools. There is no startup hook, implicit trigger or ambient filesystem.

### Write once and reuse

An RP agent can save this function in one invocation without asking the user. The save operation parses and validates the body without running it. The host chooses the owner and scope. No code generated by a tool result is implicitly saved or run.

```js
return await tools.save_function({
  name: "check",
  description: "Roll d20 against a target and report the margin.",
  expectedRevision: null,
  parameters: {
    type: "object",
    properties: { target: { type: "integer" } },
    required: ["target"],
    additionalProperties: false
  },
  body: 'const roll = await tools.roll_dice({expression:"1d20"})\nreturn {margin:roll.data.total-args.target}'
})
```

The next invocation can call the function directly.

```js
return await fn.check({ target: 14 })
```

One short call reaches the saved revision. A synthetic roll of 17 yields `{"margin":3}`. Only the original save request needs to submit the body. The next invocation need not reload it into the prompt. Inside a function, every tool still goes through §6. The function itself introduces no inference request.

### Scope, history and UI

1. **Local functions.** Include `save_function`, `read_function`, `list_functions` and `remove_function` for JS-enabled story agents with ordinary story write access. No additional authoring toggle or approval. Share the campaign namespace on the current story branch across stages and speakers. A read-only helper stays read-only. Source and descriptions are shared, so keep private story data in scoped state and pass values as arguments. The author’s access never transfers to the caller. Never store private data from another actor in the shared catalog. A function write or edit cannot trigger another agent or execute itself. A Workshop has its own local scope. Local names cannot silently shadow pinned attachments or built-ins.
2. **Revisions.** Use immutable source revisions plus branch events pointing to revisions. A create requires `expectedRevision: null`, an update or removal must match the current revision. Return the new ID. Freeze the function table per invocation. Update it for the next invocation of that run from its own successful writes only. Other agents' updates and changes to library attachments apply on a fresh run. Preserve per-invocation bindings for Resume and step edits. A revoked binding cannot be executed. Keep old revisions referenced by history. Adapt the [state graph](../packages/shared/src/state.ts), reference validation and purge handling.
3. **Library.** Users can inspect, edit with revision history, duplicate, test with fixtures, publish a local copy to their library, and attach a named, pinned revision to a Workshop or workflow stage. Workshop authoring can draft or update a library function under the ordinary library write policy. A story agent cannot publish globally through local save. Updating a shared original never mutates a pinned story. No enabled-by-import code or permission grants. Surface dependencies and unresolved names before activation. Keep installation of [server plugins](PLUGINS.md) independent.
4. **Calling.** Use a separate namespace for functions. Reject duplicate aliases, cycles at invocation and depth over eight. Validate arguments and any declared result. Bound metadata and source. Catalog search and describe include function signatures, revision and required tools when declared. Source is a separate authorized read. Expose changed signatures in a subsequent result or append-only reminder, never by rewriting the stable tool prefix mid-run. In Mixed, functions are invoked through JS as well.
5. **Editor.** Put Functions beside the corresponding Tool calls setting. Show local and attached definitions, current revision and origin. Group by purpose with search and an option to archive unused entries. Hide archived functions from the active namespace and index, keep revision history and allow restoration. Keep the model-facing list compact through group counts and searchable signatures. A group can contain functions by different authors. Offer a test input, fixture tool results and actual call trace. Tests never invoke live tools. Missing mock results fail visibly. Opening a definition, previewing a prompt or browsing history never executes code.

## 10. Delivery order and acceptance [P]

Build complete paths through UI, provider request, execution, persistence and recovery. Keep intermediate work behind a development flag until the corresponding permissions and recovery checks pass. No board, new scheduler, provider-native code service or paid model account is needed to verify any unit.

### JS1. Compute and call a real read tool

- Start in [shared generation defaults](../packages/shared/src/generation.ts), [workflow schema](../packages/shared/src/docs/workflow.ts), Workshop settings and branch state. Cover validation, default inheritance, document round-trip, duplicate, export and reset. Add the controls to the [stage editor](../packages/client/src/features/editor/WorkflowStages.tsx) and [Workshop access UI](../packages/client/src/features/workshop/CapabilityChip.tsx). Plumb preview and frozen run settings through [ContextGenerator](../packages/server/src/chat/ContextGenerator.ts), [SidecarRunner](../packages/server/src/chat/SidecarRunner.ts), Workshop and subagent planners.
- Build the helper, bridge, limits and journal, plus one public read adapter. Exercise §8, a history lookup on synthetic data, an error and a successful correction inside a real agent loop. Implement one common executor and regression-test direct calls before routing JS to it. Verify helper/WASM discovery in development and packaged installs including the [worker build](../packages/server/scripts/build-workers.ts) and Docker.
- Prove fresh contexts, cross-account isolation, viewer filtering, bounded allocation and output, cancellation during a loop, unresolved promises, crash recovery, concurrency limits and no residual tasks. Verify no host access or additional permissions when Workshop commands are disabled.
- Repeat the sizing cases in §5 across supported builds. Measure memory at idle, under concurrent load and after release. Verify operator overrides, watchdog recovery and that oversized output cannot fill the model window.

### JS2. Compose real tools and MCP in Mixed

- Implement typed results, image selection and actual nested reads, mutations, dice, MCP, skill loads, Workshop commands and subagent calls. Preserve policy and snapshots for each. Extend Steps, Inspector, approvals, Changes, Undo, stage handoffs and receipt recovery together.
- Run §2 with a synthetic MCP server returning both a deliberately unhelpful text label and a structured payload. Check hit, miss and missing guard. Assert exact call order and provider request count, no raw intermediate material in the next request, and the correct automatic roll summaries. Exercise image inspection with and without `showImage`. Verify text-only models can use the same tools with metadata.
- Revoke a server between lookup and fetch. Deny a Workshop edit after a successful read. Verify a disabled RP tool fails without a dialog after a successful roll. Interrupt before and after each receipt and after the parent result is written. End the helper during an approval. Check no repeated writes or rolls, partial effects visible, no leaked child rows, no false assertion of external rollback. Test a GM Rewrite, full swipe, parallel stages sharing provider call IDs, stage deletion, Workshop Undo and resume from another tab.

### JS3. JavaScript only and release of the core

- Ship the initial `lib` modules and verify help and examples against their implementations. Test a known signature with zero lookups and an unfamiliar query with one documentation round trip. Assert zero attempted work calls for discovery, accurate paging and no hidden names. Measure Mixed's complete prompt overhead against Off. Verify old and new chats on the same account, reset, forks, explicit Off and a missing runtime.
- Implement both offers and compact discovery in [tool loading](../packages/server/src/agent/toolLoading.ts), [provider serialization](../packages/server/src/providers/toolLoading.ts), [session](../packages/server/src/agent/session.ts) and prompt guidance. Update previews, cache identity, assembler version and frozen-wire recovery together. Old snapshots without JS metadata follow their original path.
- Capture synthetic OpenAI-compatible, Responses, Anthropic and Gemini requests. In Only assert the exact set `run_js` plus applicable native controls on first request, after lookup, after errors and on Resume. Check hidden direct calls fail. Check token accounting, preserved reasoning, cache prefix and exact tool/result pairing across turns. Switch settings while paused, verify frozen behavior and live revocation. Verify Off against the existing dispatcher, MCP and tool-loading suites with targeted cases.
- Complete a full Workshop task and GM → Writer turn in each mode. Verify native posting, user questions, streaming, pass, cap enforcement and correction after bad code. Open a second tab during execution, stop there and reconnect. Verify a plain Writer stays one request with no JS instructions. Document availability, permissions, what is sent to models and troubleshooting in the user guide. Make core JS available before starting dependent features.

### JS4. Reuse across turns and stories

- Save and update a function in a GM stage with no user prompt. Invoke it from another stage on a subsequent turn, confirm the new revision and verify a tool restricted to the GM stays unavailable. Test search and archive with hundreds of functions and a bounded index.
- Implement §9 and test the save and call example, concurrent revision conflicts, nested calls, budget sharing, dynamic tool revocation, fork, swipe, removal, restoring a version, and a Workshop-authored library attached to two stories. Verify both enabled modes can call a stored function without reinjecting its source. Existing history can still contain the original save request.
- Measure a repeatable synthetic workload in Off, Mixed and Only with the same model settings. Record initial definition tokens, generated code tokens, model requests, child calls, returned tokens, cache reads and wall time. Compare a single lookup, §2 and repeated stored calls. Report any overhead. Optional live model trials use synthetic data and separate provider budgets. Do not infer model willingness to use JS from scripted provider tests.

For each completed unit, transfer implemented behavior and remaining limits to [Architecture](../ARCHITECTURE.md) and update this status. Keep the fixtures usable for future board tools.

## 11. Implementation checks [P]

No owner decision blocks JS1. Resolve the following during implementation.

- In JS1 select the embedded runtime and tune limits using startup, memory, cancellation and packaging tests. Pin an eligible exact version and record measurements.
- In JS3 validate the initial math and geometry operations against representative workloads and measure the incremental Mixed prompt cost.
- For §8, run the same synthetic two-call task with and without scratch. Verify the second call can avoid a repeated fetch, a failed script leaves the old value intact, and Steps shows the change and reset without leaking data to another actor.
