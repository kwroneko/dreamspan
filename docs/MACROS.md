# Preset macros

Dreamspan implements SillyTavern's `Macros 2.0` engine (based on SillyTavern commit `06bde939`) for expanding `{{macros}}` in presets, character cards, lorebooks, notes, and template messages. In presets, macros expand in prompt entries, utility prompts, end-of-request texts, prefills, and regex script patterns, replacements, and trim strings.

Plugins can also register additional macros through Dreamspan's macro registry.

## Syntax and shorthands

- **Calls:** Case-insensitive `{{name}}`, `{{name::arg1::arg2}}`, `{{name:arg}}`, or `{{name arg}}`. Only `::` splits multiple arguments; after a single `:` or whitespace, the rest is one argument.
- **Nesting:** Nested macros evaluate inside-out, left to right (e.g., `{{getvar::{{char}}_mood}}`). Unknown macros or calls with wrong argument counts/types remain literal, with any nested macros inside them still expanded.
- **Scoped blocks:** `{{name}}…{{/name}}` passes the block as the macro's last argument, trimmed and dedented unless `#` is placed on the opener (e.g., `{{#if …}}…{{/if}}`).
- **Escapes:** `\{` and `\}` unescape to literal braces after expansion.
- **Legacy markers:** `<USER>`, `<BOT>`, `<CHAR>`, `<GROUP>`, `<CHARIFNOTGROUP>`, and `{{time_UTC+N}}` / `{{time_UTC-N}}` are rewritten to their modern `{{…}}` equivalents before parsing.
- **Variable shorthands:** `{{.name}}` (chat/local) and `{{$name}}` (global, see [stubbed/limited macros](#registered-but-stubbed-or-not-wired-up-in-presets) below) support operators `=`, `+=`, `-=`, `++`, `--`, `||`, `??`, `||=`, `??=`, `==`, `!=`, `>`, `>=`, `<`, and `<=`.

## Supported SillyTavern macros

### Names and cast

| Macro | Aliases | Notes |
| --- | --- | --- |
| `{{user}}` | — | Selected persona's model name (`nickname \|\| name`), pinned binding, or `User` if none. |
| `{{char}}` | — | Active character's name (or comma-joined cast in multi-character chats), or pinned binding. |
| `{{group}}` | `{{charIfNotGroup}}` | Comma-joined names of all characters in the cast. |
| `{{groupNotMuted}}` | — | Comma-joined names of unmuted / present characters. |
| `{{notChar}}` | — | Everyone in the cast except the current speaker (including the user). |

### Card and persona fields

| Macro | Aliases | Notes |
| --- | --- | --- |
| `{{charDescription}}` | `{{description}}` | Joined descriptions of active cast characters. |
| `{{charPersonality}}` | `{{personality}}` | Joined personalities of active cast characters. |
| `{{charScenario}}` | `{{scenario}}` | Joined scenarios of active cast characters. |
| `{{persona}}` | — | Selected persona's description. |
| `{{charPrompt}}` | — | Card's system prompt (`system_prompt`). |
| `{{charInstruction}}` | — | Card's post-history instructions (`post_history_instructions`). |
| `{{charDepthPrompt}}` | — | Card's Character's Note / depth prompt. |
| `{{charCreatorNotes}}` | `{{creatorNotes}}` | Card's creator notes. |
| `{{mesExamples}}` | — | Card's example dialogue formatted into `<START>` blocks. |
| `{{mesExamplesRaw}}` | — | Card's raw example dialogue field. |
| `{{charFirstMessage}}` | `{{greeting}}` | First message (`0` or omitted) or alternate greeting (`{{greeting::1}}`, `{{greeting::2}}`, …). |
| `{{charVersion}}` | `{{version}}`, `{{char_version}}` | Card's version string (verbatim, not macro-expanded). |
| `{{original}}` | — | Replaced prompt text (once per expansion) when a card prompt override or replacement note replaces a preset prompt; stays literal otherwise. |

### Chat history and generation state

| Macro | Aliases | Notes |
| --- | --- | --- |
| `{{lastMessage}}` | — | Text of the last message in the path. |
| `{{lastMessageId}}` | — | Zero-based index of the last message. |
| `{{lastUserMessage}}` | — | Text of the last non-system user message. |
| `{{lastCharMessage}}` | — | Text of the last non-system character message. |
| `{{lastSwipeId}}` | — | Number of versions (swipes) on the last message. |
| `{{currentSwipeId}}` | — | 1-based selected version index of the last message. |
| `{{allChatRange}}` | — | `0-<lastMessageId>` (empty when chat is empty). |
| `{{model}}` | — | Selected model key. |
| `{{lastGenerationType}}` | — | `normal`, `swipe`, `impersonate`, `continue`, or `quiet`. |
| `{{maxPrompt}}` | `{{maxPromptTokens}}` | `maxContextTokens - maxResponseTokens`. |
| `{{maxContext}}` | `{{maxContextTokens}}` | Active context budget in tokens. |
| `{{maxResponse}}` | `{{maxResponseTokens}}` | Active max reply length in tokens. |
| `{{summary}}` | — | Combined text of active, due summary notes on the current path. |

### Time and date

| Macro | Aliases | Notes |
| --- | --- | --- |
| `{{time}}` | — | Local time (`h:mm A`); accepts an optional `UTC±N` offset (`{{time::UTC+2}}` or `{{time_UTC+2}}`). |
| `{{date}}` | — | Local date (`MMMM D, YYYY`). |
| `{{weekday}}` | — | Weekday name (`Sunday`–`Saturday`). |
| `{{isotime}}` | — | 24-hour time (`HH:mm`). |
| `{{isodate}}` | — | ISO date (`YYYY-MM-DD`). |
| `{{datetimeformat::fmt}}` | — | Moment.js `en` format tokens. Week-based (`w`, `W`, `gg`, `GG`, `e`, `E`) and era (`N`, `y`) tokens are unsupported and pass through literally. |
| `{{idleDuration}}` | `{{idle_duration}}` | Humanized duration since the previous user message before the latest message (`just now` if none). |
| `{{timeDiff::left::right}}` | — | Humanized relative difference between two timestamps. |

### Chat (local) variables

Persisted per chat branch as `var.set` events (capped at 1 MB per value):

- `{{setvar::name::value}}`, `{{addvar::name::value}}`, `{{incvar::name}}`, `{{decvar::name}}`
- `{{getvar::name}}`, `{{hasvar::name}}` (`{{varexists}}`), `{{deletevar::name}}` (`{{flushvar}}`)
- `{{setvarkey::name::key::value}}` (`{{setvarindex}}`), `{{getvarkey::name::key}}` (`{{getvarindex}}`)
- Shorthands: `{{.name}}`, `{{.name = value}}`, `{{.name++}}`, etc.

### Control flow, utilities, and randomness

- `{{if::cond::then}}` and scoped `{{if cond}}…{{else}}…{{/if}}` (supports `!` negation, `#` raw block flag, and bare macro or `.var`/`$var` conditions; only the chosen branch expands)
- `{{trim}}` (inline removes surrounding newlines; scoped `{{trim}}…{{/trim}}` trims block content)
- `{{space}}` / `{{space::N}}`, `{{newline}}` / `{{newline::N}}`, `{{noop}}`, `{{reverse::text}}`
- `{{// comment}}` / `{{comment::text}}` and block comments `{{//}}…{{///}}` (arguments still evaluate before being discarded, matching ST)
- `{{random::a::b::c}}` (or comma-separated `{{random a,b,c}}`), `{{pick::a::b::c}}`, `{{roll::NdS±M}}` (or `{{roll::S}}`)

### Preset regex scripts

- `{{match}}` is supported in regex script replacement strings (in addition to normal macro expansion on regex patterns, replacements, and trim strings).

## Dreamspan-specific preset macros

In addition to SillyTavern's macros, presets can use:

- `{{speaker}}` — the in-chat name of the card the model is writing as on this turn (used by end-of-request turn prompts; stays literal outside a generation).
- `{{direction}}` — the one-turn guidance entered in the composer (used by the direction end-of-request prompt; stays literal outside a generation).
- **Utility-prompt placeholders** (literal replacements specific to individual fields, not general macros):
  - `{0}` in `wi_format`
  - `{{title}}` and `{{cast}}` in `merge_section_prompt` / `merge_join_prompt`
  - `{{absentCount}}`, `{{absentNames}}`, and `{{mergedNames}}` in `absent_gap_prompt` / `absent_join_prompt`
  - `<FIELDNAME>` in card join prefix/suffix templates

## Registered, but stubbed or not wired up in presets

These macros are recognized by the engine (so they do not leak to the model as literal `{{…}}` text), but have stubbed or partial behavior in presets:

| Macros | Behavior in Dreamspan presets |
| --- | --- |
| **Global variables:** `{{setglobalvar}}`, `{{addglobalvar}}`, `{{incglobalvar}}`, `{{decglobalvar}}`, `{{getglobalvar}}`, `{{hasglobalvar}}` (`{{globalvarexists}}`), `{{deleteglobalvar}}` (`{{flushglobalvar}}`), `{{setglobalvarkey}}` (`{{setglobalvarindex}}`), `{{getglobalvarkey}}` (`{{getglobalvarindex}}`), and `{{$name}}` shorthands | **Not persisted across turns.** Values written in one prompt can be read by later prompts in the *same* assembly pass, then reset to empty on the next turn. |
| `{{outlet::key}}` | **Always empty (`""`).** The assembler does not populate prompt outlets, and lorebook entries set to the `outlet` position are skipped with an assembly warning. |
| `{{input}}` | **Always empty (`""`).** Use `{{direction}}` for one-turn composer guidance. |
| `{{firstIncludedMessageId}}`, `{{firstDisplayedMessageId}}` | **Always empty (`""`).** Not populated by the assembler. |
| `{{isMobile}}` | **Always `"false"`.** |
| `{{hasExtension::name}}` | **Always `"false"`.** SillyTavern extensions do not run in Dreamspan. |
| `{{banned::word}}` | **Always empty (`""`).** Stripped from prompts, matching ST chat completion. |
| **Instruct / text-completion macros:** `{{instructStoryStringPrefix}}`, `{{instructStoryStringSuffix}}`, `{{instructUserPrefix}}` (`{{instructInput}}`), `{{instructUserSuffix}}`, `{{instructAssistantPrefix}}` (`{{instructOutput}}`), `{{instructAssistantSuffix}}` (`{{instructSeparator}}`), `{{instructSystemPrefix}}`, `{{instructSystemSuffix}}`, `{{instructFirstAssistantPrefix}}` (`{{instructFirstOutputPrefix}}`), `{{instructLastAssistantPrefix}}` (`{{instructLastOutputPrefix}}`), `{{instructStop}}`, `{{instructUserFiller}}`, `{{instructSystemInstructionPrefix}}`, `{{instructFirstUserPrefix}}` (`{{instructFirstInput}}`), `{{instructLastUserPrefix}}` (`{{instructLastInput}}`), `{{defaultSystemPrompt}}` (`{{instructSystem}}`, `{{instructSystemPrompt}}`) | **Always empty (`""`).** Text completion is out of scope, so these resolve as in ST with instruct mode turned off. |
| `{{systemPrompt}}` | Resolves to the card's `system_prompt` only (no ST text-completion fallback; empty if the card has none). |
| `{{chatStart}}`, `{{exampleSeparator}}` (`{{chatSeparator}}`) | Always `"***"` (ST's default context template value). |

## Unsupported SillyTavern macros

Any macro not listed above is unknown to the engine and stays literal `{{…}}` text in the assembled prompt. Common SillyTavern macros that are **not supported** include:

- **Story-string / context-template and Author's Note macros:** `{{authorsNote}}`, `{{charAuthorsNote}}`, `{{defaultAuthorsNote}}`, `{{wiBefore}}` / `{{loreBefore}}`, `{{wiAfter}}` / `{{loreAfter}}`, `{{anchorBefore}}`, `{{anchorAfter}}`, `{{charJailbreak}}` (use `{{charInstruction}}` instead).
- **Chat-input and reasoning template macros:** `{{bias …}}`, `{{reasoning}}`, `{{reasoningPrefix}}`, `{{reasoningSuffix}}`, `{{reasoningSeparator}}`.
- **STscript, Quick Reply, and closure macros:** `{{pipe}}`, `{{var::…}}`, `{{arg::…}}`, `{{timesIndex}}`, `{{qr}}`, etc.
- **Extension-registered macros:** Any macro added by SillyTavern built-in or third-party extensions other than `{{summary}}` (such as Vector Storage / RAG, Objective, Tracker, TTS, Image Generation, or MVU), as well as any macros introduced in SillyTavern after commit `06bde939`.

## Behavioral differences and safety limits

- **Freezing and prompt caching:** Volatile macros (`{{random}}`, `{{roll}}`, `{{pick}}`, and time macros) are frozen per draw site so re-expansions stay deterministic. Enabled prompts placed above the cache breakpoint that use volatile macros show a "Changes every reply" warning in the preset editor.
- **`{{pick}}` hashing:** Seeded by chat, text, and offset like ST, but uses Dreamspan's hash instead of `seedrandom`, so the selected choice for a given seed differs from ST.
- **Card-field name bindings:** Macros inside expanded card fields follow the surrounding prompt's name bindings rather than rebinding to the page's active character/persona.
- **Malformed macros:** Where ST's Chevrotain recovery can swallow following text on malformed input, Dreamspan leaves the malformed macro literal and resumes scanning after `{{`.
- **Execution bounds:** To prevent macro bombs from untrusted cards or presets, a single expansion is capped at nesting depth **32**, **10,000** macro evaluations, **262,144** characters per text piece, **4,000,000** work units, and **1 MB** per variable value. Hitting a limit omits only that piece and records an assembly issue.
